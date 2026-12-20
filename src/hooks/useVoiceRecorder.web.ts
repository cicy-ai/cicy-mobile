// Copyright 2026 CiCy AI
// SPDX-License-Identifier: Apache-2.0

// Browser voice input, two paths running side by side on one microphone:
//
//   live   — raw PCM streamed over a WebSocket to the machine's
//            /api/stt/live, which relays it to a realtime recogniser. The
//            words come back WHILE the user is speaking (`liveText`).
//   upload — MediaRecorder → the machine's /api/stt (the endpoint the native
//            app uses). Always recorded, used only when the live path is not
//            there (older machine, socket refused, recogniser down), so
//            voice never depends on the newer endpoint.
//
// Plus a live input level for the waveform.
//
// Metro picks this file over useVoiceRecorder.ts on web, so the native speech
// and audio modules are never loaded in a browser.

import { useCallback, useEffect, useRef, useState } from 'react';

import { getSttAgent, transcribeBlob } from '@/src/api/stt';
import { getDeviceLocale, normalizeChineseVariant } from '@/src/lib/locale';
import { useAuthStore } from '@/src/store/auth';

const MIN_RECORD_MS = 350;
// A forgotten recording must not run for ever (and Whisper has an upload cap).
const MAX_RECORD_MS = 3 * 60 * 1000;
// The realtime recogniser takes 24 kHz mono PCM16.
const LIVE_RATE = 24000;
const LIVE_CHUNK = LIVE_RATE / 10; // 100 ms per frame
// After "stop" the finished sentence is normally back in well under a second.
const LIVE_FINAL_MS = 6000;

// Hands the microphone's samples to the page. Runs on the audio thread.
const PCM_WORKLET = `
class CicyPcm extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch && ch.length) this.port.postMessage(ch.slice(0));
    return true;
  }
}
registerProcessor('cicy-pcm', CicyPcm);
`;

type Live = {
  ws: WebSocket;
  text: string;
  failed: boolean;
  final: string | null;
  onFinal: null | (() => void);
  queue: ArrayBuffer[];
  buf: Float32Array;
  fill: number;
};

export type VoicePhase = 'idle' | 'recording' | 'transcribing';

type Options = {
  onTranscript: (text: string) => void;
  onError?: (msg: string) => void;
  language?: string;
};

/** Can this browser record at all? (Needs HTTPS and MediaRecorder.) */
export function voiceInputSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.isSecureContext !== false &&
    typeof navigator !== 'undefined' &&
    !!navigator.mediaDevices?.getUserMedia &&
    typeof window.MediaRecorder !== 'undefined'
  );
}

// Safari records MP4/AAC, everything else WebM/Opus. The file name's
// extension is what the transcription service goes by.
const FORMATS: [mime: string, ext: string][] = [
  ['audio/webm;codecs=opus', 'webm'],
  ['audio/webm', 'webm'],
  ['audio/mp4', 'm4a'],
  ['audio/ogg;codecs=opus', 'ogg'],
];
function pickFormat(): [string, string] {
  for (const f of FORMATS) {
    try {
      if (MediaRecorder.isTypeSupported(f[0])) return f;
    } catch { /* try the next one */ }
  }
  return ['', 'webm'];
}

function micErrorMessage(e: any): string {
  const name = String(e?.name || '');
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'mic_denied';
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'mic_missing';
  if (name === 'NotReadableError' || name === 'AbortError') return 'mic_busy';
  return String(e?.message ?? e);
}

export function useVoiceRecorder(options: Options) {
  const [phase, setPhase] = useState<VoicePhase>('idle');
  // What the recogniser has heard so far in this recording ('' without live).
  const [liveText, setLiveText] = useState('');
  const liveRef = useRef<Live | null>(null);
  const nodeRef = useRef<AudioWorkletNode | null>(null);
  const phaseRef = useRef<VoicePhase>('idle');
  const updatePhase = (p: VoicePhase) => {
    phaseRef.current = p;
    setPhase(p);
  };
  // Callbacks are read at the moment they fire, never from a stale render.
  const optsRef = useRef(options);
  optsRef.current = options;

  const startingRef = useRef(false);
  const pendingStopRef = useRef<null | { cancel?: boolean }>(null);
  const startedAtRef = useRef(0);
  const streamRef = useRef<MediaStream | null>(null);
  const recRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const extRef = useRef('webm');
  const ctxRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const bufRef = useRef<Uint8Array<ArrayBuffer> | null>(null);
  const capRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Let go of the microphone at once — the browser's "recording" indicator
  // must go out the moment the user stops, not when the upload finishes.
  const release = useCallback(() => {
    if (capRef.current) clearTimeout(capRef.current);
    capRef.current = null;
    streamRef.current?.getTracks().forEach((tr) => tr.stop());
    streamRef.current = null;
    analyserRef.current = null;
    try { nodeRef.current?.disconnect(); } catch { /* gone */ }
    nodeRef.current = null;
    void ctxRef.current?.close().catch(() => undefined);
    ctxRef.current = null;
  }, []);

  useEffect(
    () => () => {
      try { recRef.current?.stop(); } catch { /* already stopped */ }
      recRef.current = null;
      try { liveRef.current?.ws.close(); } catch { /* closed */ }
      liveRef.current = null;
      release();
    },
    [release],
  );

  /** Input loudness right now, 0…1. Polled by the waveform. */
  const getLevel = useCallback((): number => {
    const an = analyserRef.current;
    const buf = bufRef.current;
    if (!an || !buf) return 0;
    an.getByteTimeDomainData(buf);
    let sum = 0;
    for (let i = 0; i < buf.length; i += 1) {
      const v = (buf[i] - 128) / 128;
      sum += v * v;
    }
    // Speech RMS sits around 0.02–0.2; lift it so quiet talkers still move the bars.
    return Math.min(1, Math.sqrt(sum / buf.length) * 5);
  }, []);

  // ── live path ───────────────────────────────────────────────────────────
  function liveSend(live: Live, pcm: ArrayBuffer) {
    if (live.failed) return;
    if (live.ws.readyState === WebSocket.OPEN) live.ws.send(pcm);
    // Still connecting: keep the first ~30 s so no opening words are lost.
    else if (live.ws.readyState === WebSocket.CONNECTING && live.queue.length < 300) live.queue.push(pcm);
  }
  function liveFlush(live: Live) {
    if (!live.fill) return;
    const out = new Int16Array(live.fill);
    for (let i = 0; i < live.fill; i += 1) {
      const v = Math.max(-1, Math.min(1, live.buf[i]));
      out[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
    }
    live.fill = 0;
    liveSend(live, out.buffer);
  }
  /** Feed microphone samples (at `rate` Hz) to the live socket. */
  function livePush(live: Live, samples: Float32Array, rate: number) {
    // A browser that ignored our 24 kHz request (rare) is resampled here.
    const step = rate / LIVE_RATE;
    for (let pos = 0; pos < samples.length; pos += step) {
      const i = Math.floor(pos);
      const next = Math.min(i + 1, samples.length - 1);
      live.buf[live.fill] = step === 1 ? samples[i] : samples[i] + (samples[next] - samples[i]) * (pos - i);
      live.fill += 1;
      if (live.fill === LIVE_CHUNK) liveFlush(live);
    }
  }
  function openLive(): Live | null {
    const { serverUrl, token } = useAuthStore.getState();
    if (!serverUrl || !token || typeof WebSocket === 'undefined') return null;
    let ws: WebSocket;
    try {
      const q = new URLSearchParams({ token, language: optsRef.current.language || getDeviceLocale().whisperLang || '' });
      const agent = getSttAgent();
      if (agent) q.set('agent_id', agent);
      ws = new WebSocket(`${serverUrl.replace(/^http/, 'ws')}/api/stt/live?${q.toString()}`);
    } catch {
      return null;
    }
    ws.binaryType = 'arraybuffer';
    const live: Live = { ws, text: '', failed: false, final: null, onFinal: null, queue: [], buf: new Float32Array(LIVE_CHUNK), fill: 0 };
    const fail = () => {
      live.failed = true;
      live.queue = [];
      live.onFinal?.();
    };
    ws.onopen = () => {
      for (const b of live.queue) ws.send(b);
      live.queue = [];
    };
    ws.onmessage = (ev) => {
      let m: any;
      try { m = JSON.parse(String(ev.data)); } catch { return; }
      if (m?.type === 'delta' && typeof m.text === 'string') {
        live.text += m.text;
        if (liveRef.current === live) setLiveText(live.text);
      } else if (m?.type === 'final') {
        live.final = String(m.text ?? '');
        live.onFinal?.();
      } else if (m?.type === 'error') {
        fail();
      }
    };
    ws.onerror = fail;
    ws.onclose = () => {
      if (live.final === null) fail();
    };
    return live;
  }
  /** Ask the live socket for the finished sentence; null = use the upload. */
  function liveFinish(live: Live | null): Promise<string | null> {
    if (!live || live.failed || live.ws.readyState !== WebSocket.OPEN) {
      try { live?.ws.close(); } catch { /* closed */ }
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      let done = false;
      const end = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { live.ws.close(); } catch { /* closed */ }
        resolve(live.failed ? null : live.final);
      };
      const timer = setTimeout(end, LIVE_FINAL_MS);
      live.onFinal = end;
      try {
        liveFlush(live);
        live.ws.send(JSON.stringify({ type: 'stop' }));
      } catch {
        live.failed = true;
        end();
      }
      if (live.final !== null) end();
    });
  }

  async function stop(opts?: { cancel?: boolean }) {
    if (startingRef.current) {
      pendingStopRef.current = opts ?? {};
      return;
    }
    if (phaseRef.current !== 'recording') return;
    const rec = recRef.current;
    recRef.current = null;
    const elapsed = Date.now() - startedAtRef.current;

    const blob = await new Promise<Blob | null>((resolve) => {
      if (!rec || rec.state === 'inactive') return resolve(null);
      rec.onstop = () => resolve(new Blob(chunksRef.current, { type: rec.mimeType || 'audio/webm' }));
      try { rec.stop(); } catch { resolve(null); }
    });
    chunksRef.current = [];
    release();
    const live = liveRef.current;
    liveRef.current = null;

    if (opts?.cancel || elapsed < MIN_RECORD_MS) {
      try {
        if (live?.ws.readyState === WebSocket.OPEN) live.ws.send(JSON.stringify({ type: 'cancel' }));
        live?.ws.close();
      } catch { /* closed */ }
      setLiveText('');
      updatePhase('idle');
      return;
    }
    updatePhase('transcribing');
    try {
      // The live sentence if the socket delivered one; otherwise the upload.
      let text = await liveFinish(live);
      if (text === null) {
        if (!blob || blob.size <= 1024) throw new Error('no_audio');
        text = (
          await transcribeBlob(blob, `audio.${extRef.current}`, {
            language: optsRef.current.language || getDeviceLocale().whisperLang,
          })
        ).text;
      } else {
        text = await normalizeChineseVariant(text);
      }
      const trimmed = text.trim();
      if (trimmed) optsRef.current.onTranscript(trimmed);
      else optsRef.current.onError?.('stt_empty');
    } catch (e: any) {
      optsRef.current.onError?.(String(e?.message ?? e));
    } finally {
      setLiveText('');
      updatePhase('idle');
    }
  }

  /** Resolves true once the microphone is live. */
  async function start(): Promise<boolean> {
    if (phaseRef.current !== 'idle' || startingRef.current) return false;
    if (!voiceInputSupported()) {
      optsRef.current.onError?.('mic_unsupported');
      return false;
    }
    startingRef.current = true;
    pendingStopRef.current = null;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      streamRef.current = stream;

      const [mime, ext] = pickFormat();
      extRef.current = ext;
      // 32 kbps Opus is plenty for speech and keeps a minute under 250 KB.
      const rec = new MediaRecorder(stream, { ...(mime ? { mimeType: mime } : {}), audioBitsPerSecond: 32000 });
      chunksRef.current = [];
      rec.ondataavailable = (ev) => {
        if (ev.data && ev.data.size) chunksRef.current.push(ev.data);
      };
      recRef.current = rec;
      rec.start();
      startedAtRef.current = Date.now();

      // Level meter + live stream. Neither may break the recording itself.
      setLiveText('');
      try {
        const Ctx: typeof AudioContext = window.AudioContext || (window as any).webkitAudioContext;
        let ctx: AudioContext;
        try { ctx = new Ctx({ sampleRate: LIVE_RATE }); } catch { ctx = new Ctx(); }
        const src = ctx.createMediaStreamSource(stream);
        const an = ctx.createAnalyser();
        an.fftSize = 512;
        src.connect(an);
        ctxRef.current = ctx;
        analyserRef.current = an;
        bufRef.current = new Uint8Array(new ArrayBuffer(an.fftSize));

        const live = ctx.audioWorklet ? openLive() : null;
        liveRef.current = live;
        if (live) {
          const modUrl = URL.createObjectURL(new Blob([PCM_WORKLET], { type: 'application/javascript' }));
          void ctx.audioWorklet
            .addModule(modUrl)
            .then(() => {
              URL.revokeObjectURL(modUrl);
              if (ctxRef.current !== ctx) return; // stopped while loading
              const node = new AudioWorkletNode(ctx, 'cicy-pcm', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
              node.port.onmessage = (ev) => livePush(live, ev.data as Float32Array, ctx.sampleRate);
              // A node only runs while it leads to the destination; mute it there.
              const mute = ctx.createGain();
              mute.gain.value = 0;
              src.connect(node);
              node.connect(mute);
              mute.connect(ctx.destination);
              nodeRef.current = node;
            })
            .catch(() => { live.failed = true; });
        }
      } catch { /* no meter, no live — the upload path still works */ }

      capRef.current = setTimeout(() => void stop(), MAX_RECORD_MS);
      updatePhase('recording');
      startingRef.current = false;
      const queued = pendingStopRef.current as null | { cancel?: boolean };
      if (queued) {
        pendingStopRef.current = null;
        void stop(queued);
      }
      return true;
    } catch (e: any) {
      startingRef.current = false;
      release();
      updatePhase('idle');
      optsRef.current.onError?.(micErrorMessage(e));
      return false;
    }
  }

  return { phase, start, stop, durationMs: 0, getLevel, startedAtRef, liveText };
}
