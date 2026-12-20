// Copyright 2026 CiCy AI
// SPDX-License-Identifier: Apache-2.0

import { Ionicons, MaterialCommunityIcons } from '@expo/vector-icons';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ActivityIndicator,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  TextInput,
  View,
  type GestureResponderEvent,
  Keyboard,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { PressableScale } from './PressableScale';
import { Text } from './Text';
import { useVoiceRecorder, voiceInputSupported } from '@/src/hooks/useVoiceRecorder';
import {
  captureMedia, pickDocuments, pickImages, type PendingAttachment,
} from '@/src/lib/attachments';
import { radius, spacing, type as typeScale, useTheme } from '@/src/theme';

const IS_WEB = Platform.OS === 'web';
// Touch-first browser (phone, Telegram Mini App) vs. mouse + keyboard.
const COARSE_POINTER =
  IS_WEB && typeof window !== 'undefined' && !!window.matchMedia?.('(pointer: coarse)').matches;
// The mic is pressed and held: no text selection, no long-press callout, and
// the page must not scroll under a finger that is sliding up to cancel.
const WEB_MIC_STYLE = IS_WEB
  ? ({ cursor: 'pointer', userSelect: 'none', touchAction: 'none', WebkitTouchCallout: 'none' } as object)
  : null;

type Props = {
  /** Controlled text — the page owns it so it can restore on send failure. */
  value: string;
  onChangeText: (s: string) => void;
  /** Tap send / keyboard go. The page reads `value` itself. */
  onSubmit: () => void;
  /** Finalized voice transcript — sent directly, independent of `value`. */
  onTranscript: (text: string) => void;
  /** Enables the ⊕ sheet + camera button; picked media lands here. */
  onPickAttachments?: (atts: PendingAttachment[]) => void;
  onError?: (msg: string) => void;
  disabled?: boolean;
  sending?: boolean;
  /** Allow send with empty text (e.g. attachments staged above). */
  canSendEmpty?: boolean;
  /** Reply in flight → the ⊕ attach button becomes a stop (icon-only). */
  busy?: boolean;
  onStop?: () => void;
};

// One-pill composer, modeled on the reference shots:
//   text mode:  [ input ………………………… (voice) (+) ]   → typing swaps icons for a send button
//   voice mode: [ (camera)   按住说话   (kbd) (+) ]  → the center IS the push-to-talk zone
// Camera goes STRAIGHT to the system camera (photo + video); ⊕ opens the
// photo/album/file sheet. Web has no voice/camera stack → plain input + send.
export function Composer({
  value,
  onChangeText,
  onSubmit,
  onTranscript,
  onPickAttachments,
  onError,
  disabled,
  sending,
  canSendEmpty,
  busy,
  onStop,
}: Props) {
  const { t } = useTranslation();
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  // Voice-first on native (按住说话 is the default prompt); web has no voice
  // stack and stays in text mode.
  const [mode, setMode] = useState<'text' | 'voice'>(IS_WEB ? 'text' : 'voice');
  // A keyboard on screen while the pill is in voice mode has nothing to type
  // into (a rename card closing, the system restoring focus): flip to text.
  useEffect(() => {
    const ev = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const sub = Keyboard.addListener(ev, () => setMode((m) => (m === 'voice' ? 'text' : m)));
    return () => sub.remove();
  }, []);
  const inputRef = useRef<TextInput>(null);
  // Tapping the ⌨ (voice→text) should immediately raise the keyboard, not just
  // swap the UI. Focus once the TextInput is mounted for this mode. Skip the
  // initial web mount (mode starts 'text' there and auto-focusing steals focus).
  const didMountRef = useRef(false);
  useEffect(() => {
    if (!didMountRef.current) { didMountRef.current = true; return; }
    if (mode === 'text') {
      // rAF: let the TextInput commit for this render before focusing.
      const raf = requestAnimationFrame(() => inputRef.current?.focus());
      return () => cancelAnimationFrame(raf);
    }
  }, [mode]);
  const [sheetOpen, setSheetOpen] = useState(false);
  // ── Web voice ────────────────────────────────────────────────────────────
  // One mic button, two gestures:
  //   tap  → dictate. The words land in the box to be checked and sent — a
  //          mis-heard instruction to an agent is expensive, and a keyboard is
  //          right there to fix it. Enter / ✓ finishes, Esc / ✕ cancels.
  //   hold → push-to-talk, exactly like the app: release sends, slide up
  //          cancels.
  const webVoice = IS_WEB && voiceInputSupported();
  const valueRef = useRef(value);
  valueRef.current = value;
  // Where the next transcript goes. Decided when the recording ends.
  const deliverRef = useRef<'send' | 'draft'>('send');
  const voiceErrorText = (m: string) => {
    const known: Record<string, string> = {
      mic_denied: 'voice.errDenied',
      mic_missing: 'voice.errMissing',
      mic_busy: 'voice.errBusy',
      mic_unsupported: 'voice.errUnsupported',
      no_audio: 'voice.errNoAudio',
      stt_empty: 'voice.errEmpty',
      stt_network: 'voice.errNetwork',
    };
    return known[m] ? t(known[m]) : m;
  };
  const { phase, start, stop, getLevel, startedAtRef, liveText } = useVoiceRecorder({
    onTranscript: (txt) => {
      if (IS_WEB && deliverRef.current === 'draft') {
        const cur = valueRef.current;
        onChangeText(cur && !/\s$/.test(cur) ? `${cur} ${txt}` : cur + txt);
        // A keyboard user carries straight on typing; on a touch screen
        // focusing would throw the on-screen keyboard over the result.
        focusDraftRef.current = !COARSE_POINTER;
        return;
      }
      onTranscript(txt);
    },
    onError: (m) => onError?.(voiceErrorText(m)),
  });
  // The box is not on screen while the pill shows "transcribing", so the
  // focus has to wait until the recorder is idle and the box is back.
  const focusDraftRef = useRef(false);
  useEffect(() => {
    if (phase !== 'idle' || !focusDraftRef.current) return;
    focusDraftRef.current = false;
    const raf = requestAnimationFrame(() => {
      const el = inputRef.current as any;
      el?.focus();
      el?.setSelectionRange?.(1e9, 1e9); // caret after the new words
    });
    return () => cancelAnimationFrame(raf);
  }, [phase]);
  // 'hold' while the pointer is still down, 'tap' once it was a short press.
  const [webMode, setWebMode] = useState<'hold' | 'tap' | null>(null);
  const [holdHint, setHoldHint] = useState(false);
  const webPressRef = useRef<{ up: () => void } | null>(null);

  const isRecording = phase === 'recording';
  const isTranscribing = phase === 'transcribing';
  const hasText = value.trim().length > 0;
  // Attach works on web too: expo-image-picker / expo-document-picker fall back
  // to a native <input type=file> in the browser. (Was gated off with !IS_WEB.)
  const canAttach = !!onPickAttachments;
  // The 按住说话 voice MODE (the whole pill is the button) is native-only. The
  // browser gets a mic button inside the text pill instead — see `webVoice`.
  const showVoice = !IS_WEB;

  // Slide-up-to-cancel (per the reference shots): while holding, moving the
  // finger up past the threshold flips the pill red and the release cancels.
  const [cancelIntent, setCancelIntent] = useState(false);
  const cancelIntentRef = useRef(false);
  const touchStartYRef = useRef(0);
  const CANCEL_DY = 60;
  const onHoldStart = (e: GestureResponderEvent) => {
    touchStartYRef.current = e.nativeEvent.pageY;
    cancelIntentRef.current = false;
    setCancelIntent(false);
    void start();
  };
  const onHoldMove = (e: GestureResponderEvent) => {
    // Track intent for the whole hold (responder fires move only between
    // grant→release, so this is inherently scoped to the press). No phase gate:
    // a fast slide-up before recording finishes starting must still cancel.
    const up = touchStartYRef.current - e.nativeEvent.pageY;
    const intent = up > CANCEL_DY;
    if (intent !== cancelIntentRef.current) {
      cancelIntentRef.current = intent;
      setCancelIntent(intent);
    }
  };
  const TAP_MS = 350;
  const finishWebVoice = (how: 'send' | 'draft' | 'cancel') => {
    deliverRef.current = how === 'send' ? 'send' : 'draft';
    setWebMode(null);
    setHoldHint(false);
    cancelIntentRef.current = false;
    setCancelIntent(false);
    void stop({ cancel: how === 'cancel' });
  };
  // Pointer-down on the mic. Everything after is tracked on the window, since
  // the button itself is replaced by the recording UI as soon as we start.
  const onWebMicDown = (e: GestureResponderEvent) => {
    if (disabled || phase !== 'idle' || webPressRef.current) return;
    const downAt = Date.now();
    const y0 = e.nativeEvent.pageY;
    let live = false;
    let released = false;
    cancelIntentRef.current = false;
    setCancelIntent(false);
    setWebMode('hold');
    const hintTimer = setTimeout(() => setHoldHint(true), TAP_MS);
    const move = (ev: PointerEvent) => {
      if (Date.now() - downAt < TAP_MS) return;
      const intent = y0 - ev.pageY > CANCEL_DY;
      if (intent !== cancelIntentRef.current) {
        cancelIntentRef.current = intent;
        setCancelIntent(intent);
      }
    };
    const up = () => {
      if (released) return;
      released = true;
      clearTimeout(hintTimer);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      webPressRef.current = null;
      setHoldHint(false);
      const held = Date.now() - downAt;
      // A short press — or a release that only happened because the browser's
      // permission prompt took the pointer away — is a tap: keep recording.
      if (held < TAP_MS || !live) {
        setWebMode('tap');
        return;
      }
      finishWebVoice(cancelIntentRef.current ? 'cancel' : 'send');
    };
    webPressRef.current = { up };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    void (start() as unknown as Promise<boolean>).then((ok) => {
      live = ok === true;
      if (!live) {
        // Could not start (denied, no mic): drop the gesture entirely.
        released = true;
        clearTimeout(hintTimer);
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', up);
        webPressRef.current = null;
        setWebMode(null);
        setHoldHint(false);
      }
    });
  };
  // Tap mode is driven from the keyboard too. Captured on the window so it
  // works wherever focus happens to be, and so Enter doesn't also send.
  useEffect(() => {
    if (!IS_WEB || webMode !== 'tap' || phase !== 'recording') return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Enter' || ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        finishWebVoice(ev.key === 'Enter' ? 'draft' : 'cancel');
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [webMode, phase]);
  // The recorder can end on its own (time cap, failure): leave no mode behind.
  useEffect(() => {
    if (phase === 'idle' && !webPressRef.current) setWebMode(null);
  }, [phase]);

  const onHoldEnd = () => {
    const cancel = cancelIntentRef.current;
    cancelIntentRef.current = false;
    setCancelIntent(false);
    void stop({ cancel });
  };

  async function runPick(fn: () => Promise<PendingAttachment[]>) {
    setSheetOpen(false);
    try {
      const atts = await fn();
      if (atts.length) onPickAttachments?.(atts);
    } catch (e: any) {
      onError?.(String(e?.message ?? e));
    }
  }

  const iconBtn = (
    name: string,
    onPress: () => void,
    opts?: { mc?: boolean; size?: number },
  ) => (
    <PressableScale onPress={onPress} disabled={disabled} haptic scaleTo={0.9} hitSlop={6} style={styles.iconBtn}>
      {opts?.mc ? (
        <MaterialCommunityIcons name={name as any} size={opts?.size ?? 24} color={theme.text} />
      ) : (
        <Ionicons name={name as any} size={opts?.size ?? 24} color={theme.text} />
      )}
    </PressableScale>
  );

  // The ⊕ attach button is ALWAYS available (an attachment picked while a
  // reply is streaming uploads right away and queues behind it); while a
  // reply is in flight a stop button sits next to it.
  const attachOrStop = () => (
    <>
      {canAttach ? iconBtn('add-circle-outline', () => setSheetOpen(true)) : null}
      {busy && onStop ? (
        <PressableScale
          onPress={onStop}
          haptic
          scaleTo={0.9}
          hitSlop={6}
          style={styles.iconBtn}
          accessibilityLabel={t('chat.stop')}
        >
          <Ionicons name="stop-circle" size={26} color={theme.danger} />
        </PressableScale>
      ) : null}
    </>
  );

  const recordingBg = cancelIntent ? theme.danger : theme.accent;

  return (
    <View style={styles.wrap}>
      {/* Hint floats above the pill while recording (reference design). */}
      {/* The words as they are heard — the recogniser answers while you talk. */}
      {IS_WEB && liveText && (isRecording || isTranscribing) ? (
        <View style={[styles.liveText, { backgroundColor: theme.surface, borderColor: theme.border }]}>
          <Text variant="body" numberOfLines={4} ellipsizeMode="head">
            {liveText}
          </Text>
        </View>
      ) : null}
      {isRecording && (!IS_WEB || webMode === 'tap' || holdHint) && (
        <Text
          variant="caption"
          style={[styles.recordHint, { color: cancelIntent ? theme.danger : theme.textMuted }]}
        >
          {cancelIntent
            ? t('voice.releaseToCancel')
            : !IS_WEB
            ? t('voice.slideUpCancelHint')
            : webMode === 'tap'
            ? t(COARSE_POINTER ? 'voice.tapHintTouch' : 'voice.tapHintKeys')
            : t('voice.holdHint')}
        </Text>
      )}
      <View
        style={[
          styles.pill,
          {
            backgroundColor: isRecording ? recordingBg : theme.surface,
            borderColor: isRecording ? 'transparent' : theme.border,
          },
        ]}
      >
        {IS_WEB && (isRecording || isTranscribing || webMode) ? (
          <>
            {webMode === 'tap' && !isTranscribing ? (
              <PressableScale
                onPress={() => finishWebVoice('cancel')}
                haptic={false}
                scaleTo={0.9}
                hitSlop={6}
                style={styles.iconBtn}
                accessibilityLabel={t('voice.cancel')}
              >
                <Ionicons name="close" size={22} color={isRecording ? theme.accentText : theme.text} />
              </PressableScale>
            ) : null}
            <View style={styles.holdZone}>
              {isRecording ? (
                <>
                  <Waveform color={theme.accentText} paused={cancelIntent} getLevel={getLevel} />
                  <RecTimer since={startedAtRef} color={theme.accentText} />
                </>
              ) : isTranscribing ? (
                <>
                  <ActivityIndicator size="small" color={theme.textMuted} />
                  <Text variant="bodyMedium" tone="muted">{t('voice.transcribing')}</Text>
                </>
              ) : (
                <ActivityIndicator size="small" color={theme.textMuted} />
              )}
            </View>
            {isRecording && webMode === 'tap' ? (
              <PressableScale
                onPress={() => finishWebVoice('draft')}
                haptic={false}
                scaleTo={0.9}
                hitSlop={6}
                style={[styles.send, { backgroundColor: theme.accentText }]}
                accessibilityLabel={t('voice.done')}
              >
                <Ionicons name="checkmark" size={20} color={theme.accent} />
              </PressableScale>
            ) : null}
          </>
        ) : mode === 'voice' && showVoice ? (
          <>
            {/* Side icons hide while recording — the pill becomes pure waveform. */}
            {!isRecording && !isTranscribing && canAttach &&
              iconBtn('camera-outline', () => void runPick(captureMedia))}
            {/* ONE always-mounted hold zone driven by the RAW responder system —
                NOT Pressable. Pressable's onTouchMove is unreliable (Pressability
                swallows move events), so slide-up-to-cancel never fired. The
                responder handlers (grant/move/release/terminate) deliver every
                move with pageY, so the upward-travel intent is tracked precisely. */}
            <View
              onStartShouldSetResponder={() => !(disabled || isTranscribing)}
              onMoveShouldSetResponder={() => !(disabled || isTranscribing)}
              onResponderGrant={onHoldStart}
              onResponderMove={onHoldMove}
              onResponderRelease={onHoldEnd}
              onResponderTerminate={onHoldEnd}
              style={styles.holdZone}
            >
              {isRecording ? (
                <Waveform color={theme.accentText} paused={cancelIntent} />
              ) : (
                <Text variant="bodyMedium" tone={isTranscribing ? 'muted' : 'default'}>
                  {isTranscribing ? t('voice.transcribing') : t('voice.holdToTalk')}
                </Text>
              )}
            </View>
            {!isRecording && !isTranscribing && (
              <>
                {iconBtn('keypad-outline', () => setMode('text'), { size: 22 })}
                {attachOrStop()}
              </>
            )}
          </>
        ) : (
          <>
            <TextInput
              ref={inputRef}
              value={value}
              onChangeText={onChangeText}
              placeholder={showVoice ? t('chat.composerPlaceholder') : t('chat.messagePlaceholder')}
              placeholderTextColor={theme.textFaint}
              multiline
              // RN-Web renders a multiline TextInput as a <textarea>; with no
              // rows it defaults to ~2 lines, so the empty composer is too tall
              // on web (native auto-sizes to 1 line and is fine). Pin rows=1 on
              // web ONLY — on native numberOfLines can CAP visible lines, which
              // we must not do. maxHeight:140 still caps growth on both.
              {...(IS_WEB ? { numberOfLines: 1 } : {})}
              // Web: Enter sends, Shift+Enter inserts a newline (chat convention).
              // Native keeps Enter = newline (send is the button / voice).
              onKeyPress={
                IS_WEB
                  ? (e: any) => {
                      const ne = e?.nativeEvent ?? {};
                      if (ne.key === 'Enter' && !ne.shiftKey) {
                        e.preventDefault?.();
                        if (!disabled && !sending && (hasText || canSendEmpty)) onSubmit();
                      }
                    }
                  : undefined
              }
              editable={!disabled}
              style={[styles.input, typeScale.body, { color: theme.text }]}
            />
            {webVoice ? (
              <View
                onStartShouldSetResponder={() => !disabled}
                onResponderGrant={onWebMicDown}
                style={[styles.iconBtn, WEB_MIC_STYLE]}
                accessibilityRole="button"
                accessibilityLabel={t('voice.mic')}
              >
                <Ionicons name="mic-outline" size={23} color={theme.text} />
              </View>
            ) : null}
            {hasText || (canSendEmpty && !sending) ? (
              <PressableScale
                onPress={onSubmit}
                disabled={disabled || sending || (!hasText && !canSendEmpty)}
                haptic={!sending}
                style={[styles.send, { backgroundColor: theme.accent, opacity: sending ? 0.6 : 1 }]}
              >
                {sending ? (
                  <ActivityIndicator size="small" color={theme.accentText} />
                ) : (
                  <Ionicons name="arrow-up" size={18} color={theme.accentText} />
                )}
              </PressableScale>
            ) : (
              <>
                {showVoice &&
                  iconBtn('account-voice', () => setMode('voice'), { mc: true, size: 22 })}
                {attachOrStop()}
              </>
            )}
          </>
        )}
      </View>

      {/* ⊕ sheet: photo / album / file (same trio as before). */}
      <Modal visible={sheetOpen} transparent animationType="fade" onRequestClose={() => setSheetOpen(false)}>
        <Pressable style={styles.backdrop} onPress={() => setSheetOpen(false)}>
          <View
            style={[
              styles.sheet,
              { backgroundColor: theme.bg, borderColor: theme.border, paddingBottom: insets.bottom + spacing.md },
            ]}
          >
            {/* No 拍照 here — the dedicated camera button already opens the
                camera directly. ⊕ is only 相册 + 文件, so 拍照 isn't duplicated. */}
            {([
              ['image-outline', t('attach.pickImage'), pickImages],
              ['document-outline', t('attach.pickFile'), pickDocuments],
            ] as const).map(([icon, label, fn]) => (
              <PressableScale key={label} onPress={() => void runPick(fn)} scaleTo={0.98} style={styles.row}>
                <Ionicons name={icon as any} size={22} color={theme.text} />
                <Text variant="body">{label}</Text>
              </PressableScale>
            ))}
            <PressableScale onPress={() => setSheetOpen(false)} scaleTo={0.98} style={[styles.row, styles.cancel]}>
              <Text variant="bodyMedium" tone="muted">{t('attach.cancel')}</Text>
            </PressableScale>
          </View>
        </Pressable>
      </Modal>
    </View>
  );
}

// Animated fake waveform (reference look): a row of thin rounded bars whose
// heights re-randomize on a short interval. Real mic metering isn't exposed
// uniformly by both speech backends, and the visual is what matters here.
const WAVE_BARS = 34;
function Waveform({ color, paused, getLevel }: { color: string; paused?: boolean; getLevel?: () => number }) {
  const [tick, setTick] = useState(0);
  // With a real meter (web) the bars are a scrolling history of how loud the
  // voice was: silence is flat, speech moves — proof the mic is hearing you.
  const histRef = useRef<number[]>([]);
  useEffect(() => {
    if (paused) return; // slide-up-to-cancel → freeze the bars (stop the pulse)
    const iv = setInterval(() => {
      if (getLevel) {
        const h = histRef.current;
        h.push(getLevel());
        if (h.length > WAVE_BARS) h.shift();
      }
      setTick((n) => n + 1);
    }, getLevel ? 70 : 120);
    return () => clearInterval(iv);
  }, [paused, getLevel]);
  const bars = [];
  for (let i = 0; i < WAVE_BARS; i += 1) {
    let h: number;
    if (getLevel) {
      const hist = histRef.current;
      const v = hist[hist.length - WAVE_BARS + i] ?? 0;
      h = 3 + Math.round(v * 21);
    } else {
      // center-weighted pseudo-random heights, reshuffled by `tick`
      const seed = Math.sin(i * 12.9898 + tick * 78.233) * 43758.5453;
      const rnd = seed - Math.floor(seed);
      const centerBoost = 1 - Math.abs(i - WAVE_BARS / 2) / (WAVE_BARS / 2);
      h = 4 + Math.round(rnd * 10 * (0.5 + centerBoost));
    }
    bars.push(<View key={i} style={[styles.waveBar, { height: h, backgroundColor: color }]} />);
  }
  return <View style={styles.wave}>{bars}</View>;
}

function RecTimer({ since, color }: { since: { current: number }; color: string }) {
  const [, setTick] = useState(0);
  useEffect(() => {
    const iv = setInterval(() => setTick((n) => n + 1), 500);
    return () => clearInterval(iv);
  }, []);
  const s = since.current ? Math.max(0, Math.floor((Date.now() - since.current) / 1000)) : 0;
  return (
    <Text variant="caption" style={{ color, fontVariant: ['tabular-nums'], minWidth: 34 }}>
      {Math.floor(s / 60)}:{String(s % 60).padStart(2, '0')}
    </Text>
  );
}

const styles = StyleSheet.create({
  wrap: {
    flex: 1,
  },
  liveText: {
    marginBottom: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
  },
  recordHint: {
    textAlign: 'center',
    marginBottom: spacing.sm,
  },
  wave: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    height: 24,
  },
  waveBar: {
    width: 3,
    borderRadius: 2,
  },
  pill: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    minHeight: 48,
    borderRadius: radius.pill,
    borderWidth: 1,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: spacing.xs,
    gap: spacing.xs,
  },
  input: {
    flex: 1,
    minHeight: 38,
    maxHeight: 140,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    paddingTop: spacing.sm + 1,
  },
  holdZone: {
    flex: 1,
    minHeight: 38,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
  },
  iconBtn: {
    width: 38,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
  },
  send: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 1,
  },
  backdrop: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.4)' },
  sheet: {
    borderTopLeftRadius: radius.lg,
    borderTopRightRadius: radius.lg,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: spacing.sm,
    paddingHorizontal: spacing.md,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingVertical: spacing.lg,
    paddingHorizontal: spacing.md,
  },
  cancel: { justifyContent: 'center' },
});
