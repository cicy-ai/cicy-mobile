// Copyright 2026 CiCy AI
// SPDX-License-Identifier: Apache-2.0

// Browser voice input: MediaRecorder → the machine's /api/stt (the same
// endpoint the native app uses), plus a live input level for the waveform.
//
// Metro picks this file over useVoiceRecorder.ts on web, so the native speech
// and audio modules are never loaded in a browser.

import { useCallback, useEffect, useRef, useState } from 'react';

import { transcribeBlob } from '@/src/api/stt';
import { getDeviceLocale } from '@/src/lib/locale';

const MIN_RECORD_MS = 350;
// A forgotten recording must not run for ever (and Whisper has an upload cap).
const MAX_RECORD_MS = 3 * 60 * 1000;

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
    void ctxRef.current?.close().catch(() => undefined);
    ctxRef.current = null;
  }, []);

  useEffect(
    () => () => {
      try { recRef.current?.stop(); } catch { /* already stopped */ }
      recRef.current = null;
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

    if (opts?.cancel || elapsed < MIN_RECORD_MS) {
      updatePhase('idle');
      return;
    }
    if (!blob || blob.size <= 1024) {
      updatePhase('idle');
      optsRef.current.onError?.('no_audio');
      return;
    }
    updatePhase('transcribing');
    try {
      const { text } = await transcribeBlob(blob, `audio.${extRef.current}`, {
        language: optsRef.current.language || getDeviceLocale().whisperLang,
      });
      const trimmed = text.trim();
      if (trimmed) optsRef.current.onTranscript(trimmed);
    } catch (e: any) {
      optsRef.current.onError?.(String(e?.message ?? e));
    } finally {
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

      // Level meter. Purely cosmetic — never let it break the recording.
      try {
        const Ctx: typeof AudioContext = window.AudioContext || (window as any).webkitAudioContext;
        const ctx = new Ctx();
        const an = ctx.createAnalyser();
        an.fftSize = 512;
        ctx.createMediaStreamSource(stream).connect(an);
        ctxRef.current = ctx;
        analyserRef.current = an;
        bufRef.current = new Uint8Array(new ArrayBuffer(an.fftSize));
      } catch { /* no meter */ }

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

  return { phase, start, stop, durationMs: 0, getLevel, startedAtRef };
}
