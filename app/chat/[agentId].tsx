// Copyright 2026 CiCy AI
// SPDX-License-Identifier: Apache-2.0

import { Ionicons, MaterialCommunityIcons } from '@expo/vector-icons';
import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useRef, useState, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ActivityIndicator,
  Image,
  Keyboard,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';

import { AgentAvatar } from '@/src/components/AgentAvatar';
import { Composer } from '@/src/components/Composer';
import { HistoryView } from '@/src/components/HistoryView';
import { LiveRecordBar } from '@/src/components/LiveRecordBar';
import { PressableScale } from '@/src/components/PressableScale';
import { Screen } from '@/src/components/Screen';
import { Text } from '@/src/components/Text';
import { api, isUnconfirmedSend } from '@/src/api/http';
import { loadQueue, saveQueue } from '@/src/lib/queueStore';
import { setSttAgent } from '@/src/api/stt';
import { markReplyDone, replyRefFor, trackReply } from '@/src/lib/replyNotify';
import { AgentTitleModal } from '@/src/components/AgentTitleModal';
import { uploadAttachment } from '@/src/api/upload';
import type { PendingAttachment } from '@/src/lib/attachments';
import { isHeadlessCicyAgent } from '@/src/lib/agentType';
import { isTelegram, showBackButton } from '@/src/lib/telegram';
import { dismissBootSplash } from '@/src/lib/bootSplash';
import { useAuthStore } from '@/src/store/auth';
import { useRecentStore } from '@/src/lib/recentAgents';
import { useSettingsStore } from '@/src/store/settings';
import { radius, spacing, useTheme } from '@/src/theme';

// Voice input relies on native speech-recognition / audio recording, neither of
// which we wire up on web — so web defaults to (and stays in) text mode.
const IS_WEB = Platform.OS === 'web';

// Prettify a model id for the header chip / picker rows (keep it short).
function modelLabel(model?: string): string {
  const m = String(model || '').trim();
  if (!m) return '默认';
  return m
    .replace(/^deepseek-/, 'DeepSeek ')
    .replace(/^claude-/, 'Claude ')
    .replace(/-/g, ' ');
}

// A model id can drive a chat completion — mirrors cicy-code's isChatModel.
// Speech-to-text (whisper) and text-to-speech (orpheus / *-tts) share the
// provider catalog but must never appear in the chat model picker.
function isChatModel(raw?: string): boolean {
  const m = String(raw || '').toLowerCase();
  if (!m) return false;
  if (m.includes('whisper')) return false;
  if (m.includes('orpheus')) return false;
  if (/(^|[/_-])tts([/_-]|$)/.test(m)) return false;
  return true;
}

type ProviderGroup = { key: string; label: string; protocol: string; models: string[] };

// The same provider label can appear twice under different API protocols
// (CiCyAi/DeepSeek each expose an anthropic AND an openai endpoint) — without
// the protocol the two groups are indistinguishable. Render it as a badge.
function protocolLabel(p?: string): string {
  const s = String(p || '').toLowerCase();
  if (s === 'anthropic') return 'Claude';
  if (s === 'openai') return 'OpenAI';
  return s ? s.toUpperCase() : '';
}

// Deep-link / notification entry lands directly on this screen with no history
// to pop — router.back() then warns "GO_BACK was not handled". Fall back to the
// agents list so the back arrow always does something sensible.
function goBack() {
  if (router.canGoBack()) router.back();
  else router.replace('/agents');
}

export default function Chat() {
  const { t } = useTranslation();
  const theme = useTheme();
  // Deep-link entry — this screen is the first content, drop the boot splash.
  useEffect(() => {
    dismissBootSplash();
  }, []);
  const {
    agentId: rawAgentId,
    title: seedTitle,
    agentType: seedType,
    machineLabel: seedMachine,
  } = useLocalSearchParams<{
    agentId: string;
    title?: string;
    agentType?: string;
    machineLabel?: string;
  }>();
  const agentId = String(rawAgentId);
  // Opening a chat is what "recently used" means for the agent lists.
  useEffect(() => {
    useRecentStore.getState().touch(useAuthStore.getState().currentTeamId, agentId);
  }, [agentId]);
  const { serverUrl, token } = useAuthStore();
  // Inside the Telegram Mini App we drop our own header and reuse Telegram's
  // native back button + title bar (saves vertical space).
  const inTg = isTelegram();
  useEffect(() => {
    if (!inTg) return;
    return showBackButton(goBack);
  }, [inTg]);

  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  // Reply in flight (port of DispatcherChat's busy machine): locked on send,
  // unlocked ONLY by the hysteresis poll below on a confirmed terminal state.
  // While busy the send button becomes a STOP button, and new messages queue.
  const [busy, setBusy] = useState(false);
  const [queue, setQueue] = useState<{ id: number; text: string }[]>([]);
  const queueSeqRef = useRef(1);
  const [pending, setPending] = useState<{ text: string; nonce: number } | null>(null);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [recording, setRecording] = useState(false);
  // Live meeting record is opt-in (settings switch in the team drawer) — the
  // button stays hidden until the user turns it on.
  const liveRecordEnabled = useSettingsStore((s) => s.liveRecord);
  // True until the first turn of a live session is sent — that first turn is
  // prefixed with a "you are a meeting assistant" instruction for the agent.
  const meetingPrimedRef = useRef(false);
  // Track keyboard visibility for the small bottom-padding bump while typing.
  const [keyboardShown, setKeyboardShown] = useState(false);
  useEffect(() => {
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const showSub = Keyboard.addListener(showEvent, () => setKeyboardShown(true));
    const hideSub = Keyboard.addListener(hideEvent, () => setKeyboardShown(false));
    return () => { showSub.remove(); hideSub.remove(); };
  }, []);

  // Voice: tell the STT layer which agent this is, so the server can bias
  // recognition and correct the transcript with this agent's context.
  useEffect(() => {
    setSttAgent(agentId);
    return () => setSttAgent(null);
  }, [agentId]);

  // Reset cross-agent state when switching chats — and restore this agent's
  // outbox (messages queued while it was busy) instead of dropping it. The
  // flush below waits until the reply state is known again so a restored
  // queue never fires into a still-running reply.
  const [busyKnown, setBusyKnown] = useState(false);
  // Which agent's queue is currently loaded. The persist effect below must not
  // run before the restore for THIS agent has landed: resetting to [] on switch
  // used to be written straight back to the store and wiped the saved queue
  // before loadQueue() could return it ("切出去再切回来队列没了").
  const queueOwnerRef = useRef<string>('');
  useEffect(() => {
    setBusy(false);
    setQueue([]);
    setBusyKnown(false);
    queueOwnerRef.current = '';
    let alive = true;
    const owner = `${serverUrl}|${agentId}`;
    void loadQueue(serverUrl, agentId).then((q) => {
      if (!alive) return;
      queueOwnerRef.current = owner;
      if (!q.length) return;
      queueSeqRef.current = Math.max(queueSeqRef.current, ...q.map((x) => x.id + 1));
      setQueue(q);
    });
    // No in-flight/done event within 5s (idle agent → nothing to report) →
    // treat as idle and let the flush proceed.
    const settle = setTimeout(() => setBusyKnown(true), 5000);
    return () => { alive = false; clearTimeout(settle); };
  }, [agentId, serverUrl]);
  useEffect(() => {
    if (queueOwnerRef.current !== `${serverUrl}|${agentId}`) return; // not restored yet
    saveQueue(serverUrl, agentId, queue);
  }, [queue, serverUrl, agentId]);

  // busy 的解锁完全事件驱动(不再有任何 current-reply 轮询):
  //   · 上锁:send() 时,或 HistoryView 应用到 in-flight 快照(onReplyInFlight)。
  //   · 解锁:HistoryView 应用到终态快照(onReplyDone —— WS current_updated
  //     携带 complete/failed)。失败在会话里以 OutcomeCard 呈现(web 同款)。
  //   · 死锁兜底:60s 没有任何终态事件(/clear 空会话、发送被吞、WS 长断),
  //     强制解锁 —— 用户永远不会被永久锁住。
  const busyGuardRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!busy) {
      if (busyGuardRef.current) { clearTimeout(busyGuardRef.current); busyGuardRef.current = null; }
      return;
    }
    busyGuardRef.current = setTimeout(() => setBusy(false), 60000);
    return () => {
      if (busyGuardRef.current) { clearTimeout(busyGuardRef.current); busyGuardRef.current = null; }
    };
  }, [busy]);
  // Send 之后的极早期(事件还没来)按下 stop 也要可用 —— busy 由 send() 直接置位,
  // 与事件无关;这里不需要任何入场 seed 请求。

  // Agent metadata — from /api/panes, fetched once on entry.
  const [agentMeta, setAgentMeta] = useState<{
    title?: string;
    agentType?: string;
    status?: string;
    machineLabel?: string;
    useCustomGateway: boolean | null;
  }>({
    // Seeded from the list row's route params — header title and the terminal
    // button paint on first frame instead of waiting for /api/panes.
    title: seedTitle ? String(seedTitle) : undefined,
    agentType: seedType ? String(seedType) : undefined,
    machineLabel: seedMachine ? String(seedMachine) : undefined,
    useCustomGateway: null,
  });

  // Model picker: the pane's provider catalog + current choice. Grouped BY
  // PROVIDER (matches cicy-code) — the same model id appears under several
  // providers, so a flat list is ambiguous ("供应商和模型分不清"). Empty
  // catalog → no picker (self-hosted agents without the field).
  const [modelInfo, setModelInfo] = useState<{
    providers: ProviderGroup[];
    current: string; // default_model ('' = platform default)
    currentProvider: string; // runtime_ai.provider_name (key) or ''
    effective: string; // what '' resolves to
    effectiveProviderLabel: string; // provider that '' resolves through
    useCustomGateway: boolean; // gateway override → provider is selectable
  } | null>(null);
  const [modelSheetOpen, setModelSheetOpen] = useState(false);
  const [modelSaving, setModelSaving] = useState(false);
  useEffect(() => {
    let alive = true;
    api.getPane(agentId).then((p: any) => {
      if (!alive || !p) return;
      // Model selection only makes sense for agents whose traffic runs through a
      // gateway we control: a cicy (headless gateway) agent, or any agent with a
      // custom local gateway. A plain official-login agent (claude-code direct,
      // no custom gateway) has no model catalog to switch — hide the picker.
      const isCicy = String(p.agent_type || seedType || '') === 'cicy';
      if (p.use_custom_gateway !== true && !isCicy) return;
      const opts = Array.isArray(p.runtime_ai_provider_options) ? p.runtime_ai_provider_options : [];
      // Dedupe providers by key (the catalog lists some twice) and drop
      // non-chat models (whisper/tts) from each provider's list.
      const byKey = new Map<string, ProviderGroup>();
      for (const o of opts) {
        const key = String(o?.key || '');
        if (!key) continue;
        // Set-dedupe: a provider's own list can repeat a model (stored config
        // was editable free text) — dupes here mean duplicate React keys.
        const models = Array.from(new Set<string>((Array.isArray(o?.models) ? o.models : []).map(String).filter(isChatModel)));
        if (!models.length) continue;
        const g = byKey.get(key);
        if (g) { for (const m of models) if (!g.models.includes(m)) g.models.push(m); }
        else byKey.set(key, { key, label: String(o?.label || key), protocol: String(o?.protocol || ''), models });
      }
      const providers = Array.from(byKey.values());
      if (!providers.length) return;
      setModelInfo({
        providers,
        current: String(p.default_model || ''),
        currentProvider: String(p.runtime_ai?.provider_name || p.runtime_ai_default?.provider_name || ''),
        effective: String(p.runtime_ai_default?.model || ''),
        effectiveProviderLabel: String(p.runtime_ai_default?.provider_label || ''),
        useCustomGateway: p.use_custom_gateway === true,
      });
    }).catch(() => {});
    return () => { alive = false; };
  }, [agentId]);

  // Pick a (provider, model) pair. On a gateway-override node the provider is
  // part of the choice (write runtime_ai.provider_name too); cloud tenants have
  // one provider, so just the model. providerKey '' + model '' = platform default.
  const pickModel = async (providerKey: string, model: string) => {
    if (modelSaving) return;
    setModelSaving(true);
    try {
      const patch =
        modelInfo?.useCustomGateway && providerKey
          ? { use_custom_gateway: true, runtime_ai: { provider_name: providerKey }, default_model: model }
          : { default_model: model };
      await api.updatePane(agentId, patch);
      setModelInfo((m) => (m ? { ...m, current: model, currentProvider: providerKey } : m));
      setModelSheetOpen(false);
    } catch (e: any) {
      setVoiceError(t('chat.modelSaveFailed', { error: String(e?.message ?? e) }));
    } finally {
      setModelSaving(false);
    }
  };

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const [panes, poll] = await Promise.all([
          api.getPanes().catch(() => []),
          api.poll().catch(() => ({ agents: [] })),
        ]);
        if (!alive) return;
        const pane = panes.find((p) => p.pane_id?.split(':')[0] === agentId);
        const agent = poll.agents?.find(
          (a: any) => (a.name || a.pane_id?.split(':')[0]) === agentId,
        );
        const useCustomGateway = pane?.use_custom_gateway === true;
        // Merge over the seed — a fetch miss must not wipe what the list knew.
        setAgentMeta((m) => ({
          title: agent?.title || pane?.title || m.title,
          agentType: pane?.agent_type || agent?.agent_type || m.agentType,
          status: agent?.status ?? m.status,
          machineLabel: (pane as any)?.machine_label ?? m.machineLabel,
          useCustomGateway,
        }));
      } catch {
        if (alive) setAgentMeta((m) => ({ ...m, useCustomGateway: null }));
      }
    })();
    return () => {
      alive = false;
    };
  }, [agentId]);

  const submit = async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || sending) return;
    setSending(true);
    setVoiceError(null);
    try {
      if (busy) {
        // Queue — no optimistic bubble for queued items (they render in the
        // queue strip until flushed).
        const id = queueSeqRef.current;
        queueSeqRef.current += 1;
        setQueue((prev) => [...prev, { id, text: trimmed }]);
        return;
      }
      // Slash commands (/clear /compact) are intercepted server-side: no committed
      // turn, no reply-in-flight — locking busy on them waits out the 15s deadlock
      // fallback for nothing. (HistoryView likewise skips their optimistic bubble.)
      if (!/^\/\w+(\s|$)/.test(trimmed)) setBusy(true);
      setPending({ text: trimmed, nonce: Date.now() }); // optimistic: show q now
      await api.sendToAgent(agentId, trimmed, true);
      notifySent(trimmed);
    } catch (e: any) {
      if (isUnconfirmedSend(e)) {
        notifySent(trimmed);
        // Delivered, just not confirmed by the pane scrape — keep the bubble
        // and the busy lock; the reply (or the poll) settles it.
        setVoiceError(t('chat.sendUnconfirmed'));
        return;
      }
      setPending(null); // failed → drop the optimistic q
      setBusy(false);
      setVoiceError(isUnconfirmedSend(e) ? t('chat.sendUnconfirmed') : t('chat.sendFailed', { error: String(e?.message ?? e) }));
    } finally {
      setSending(false);
    }
  };

  // Dispatch an already-built message body: queue if a reply is in flight, else
  // lock busy + paint the optimistic bubble + POST. Shared by text send and the
  // attachment auto-send.
  const dispatchBody = async (body: string) => {
    if (busy) {
      const id = queueSeqRef.current;
      queueSeqRef.current += 1;
      setQueue((prev) => [...prev, { id, text: body }]);
      return;
    }
    // Slash commands don't lock busy (see submit()).
    if (!/^\/\w+(\s|$)/.test(body)) setBusy(true); // lock immediately — don't wait for the poll to notice
    setPending({ text: body, nonce: Date.now() });
    await api.sendToAgent(agentId, body, true);
    notifySent(body);
  };

  // Attachments send THE MOMENT they're picked — no chip parked above the
  // composer waiting for a manual send. While uploading they show as a loading
  // card (spinner), then the message goes out and the card clears. Any text
  // already typed rides along as the caption.
  const sendAttachments = async (atts: PendingAttachment[]) => {
    if (!atts.length || sending) return;
    const caption = input.trim();
    setInput('');
    setAttachments(atts); // render as loading cards while they upload
    setSending(true);
    setVoiceError(null);
    try {
      const refs: string[] = [];
      let failed = 0;
      for (const a of atts) {
        try {
          const r = await uploadAttachment(agentId, a.uri, a.name, a.mime);
          const isVid = a.kind === 'video' || r.contentType.startsWith('video/');
          // Embed the ABSOLUTE host path (from file_ref) so the agent can Read it
          // (web parity; the renderer maps it back to a preview/download URL).
          const abs = r.fileRef
            ? '/' + r.fileRef.replace(/^file:\/\//, '').replace(/^\/+/, '')
            : r.url;
          refs.push(r.isImage ? `![${r.name}](${abs})` : `[${isVid ? '🎬 ' : ''}${r.name}](${abs})`);
        } catch {
          failed += 1;
        }
      }
      if (failed) setVoiceError(t('attach.uploadFailed', { count: failed }));
      if (!refs.length) return; // nothing uploaded → abort (finally clears the cards)
      const body = `${caption ? `${caption}\n\n` : ''}${refs.join('\n\n')}`;
      await dispatchBody(body);
    } catch (e: any) {
      if (!isUnconfirmedSend(e)) {
        setPending(null);
        setBusy(false);
      }
      setVoiceError(isUnconfirmedSend(e) ? t('chat.sendUnconfirmed') : t('chat.sendFailed', { error: String(e?.message ?? e) }));
    } finally {
      setAttachments([]); // clear the loading cards
      setSending(false);
    }
  };

  const send = async () => {
    const text = input.trim();
    if (!text) return;
    if (sending) return;
    setInput('');
    setSending(true);
    setVoiceError(null);

    try {
      const body = text;
      // Slash commands don't lock busy (see submit()).
      if (!/^\/\w+(\s|$)/.test(body)) setBusy(true); // lock immediately — don't wait for the poll to notice
      setPending({ text: body, nonce: Date.now() });
      await api.sendToAgent(agentId, body, true);
      notifySent(body);
    } catch (e: any) {
      if (isUnconfirmedSend(e)) {
        notifySent(text);
        setVoiceError(t('chat.sendUnconfirmed')); // delivered — keep bubble + busy, don't restore
      } else {
        setPending(null);
        setBusy(false);
        setInput((cur) => cur || text); // restore what the user typed
        setVoiceError(t('chat.sendFailed', { error: String(e?.message ?? e) }));
      }
    } finally {
      setSending(false);
    }
  };

  // Idle flush: when the reply completes and the queue is non-empty, merge the
  // queued messages into ONE send (order preserved). A failed flush restores the
  // batch, which re-fires this effect — WITHOUT the backoff that's an unthrottled
  // infinite retry loop while offline (error toast per network RTT, forever).
  const flushRetryRef = useRef(0);
  useEffect(() => {
    if (busy || sending || queue.length === 0 || !busyKnown) return;
    const attempt = flushRetryRef.current;
    const delay = attempt === 0 ? 0 : Math.min(15000, 1500 * 2 ** (attempt - 1));
    const timer = setTimeout(() => {
      // Isolate slash commands (web parity): a leading /clear or /compact is sent
      // ALONE (one round), otherwise merge only the leading run of consecutive
      // NON-slash messages, breaking at the first slash. A slash that isn't the
      // first token of its own message is sent as literal text (not intercepted),
      // so never fold it into a combined body.
      const isSlash = (s: string) => /^\/\w+(\s|$)/.test(s.trim());
      let take = 1;
      if (!isSlash(queue[0].text)) {
        while (take < queue.length && !isSlash(queue[take].text)) take += 1;
      }
      const batch = queue.slice(0, take);
      setQueue((prev) => prev.slice(take));
      const body = batch.map((b) => b.text).join('\n');
      // Slash commands don't lock busy (no committed turn / reply-in-flight).
      if (!isSlash(body)) setBusy(true);
      setPending({ text: body, nonce: Date.now() });
      api.sendToAgent(agentId, body, true).then(() => {
        flushRetryRef.current = 0;
        notifySent(body);
      }).catch((e: any) => {
        if (isUnconfirmedSend(e)) {
          notifySent(body);
          // Delivered — re-queuing it would send the batch twice.
          flushRetryRef.current = 0;
          setVoiceError(t('chat.sendUnconfirmed'));
          return;
        }
        flushRetryRef.current += 1;
        setPending(null);
        setBusy(false);
        setVoiceError(t('chat.sendFailed', { error: String(e?.message ?? e) }));
        // put the batch back so nothing is lost
        setQueue((prev) => [...batch, ...prev]);
      });
    }, delay);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busy, sending, queue.length, busyKnown]);

  // Stop the current generation: cicy (headless) → gateway cancel; terminal
  // agents (claude/codex) → Escape into the pane. Mirrors DispatcherChat.
  const stopGeneration = async () => {
    if (!busy) return;
    try {
      if (isHeadlessCicyAgent(agentMeta.agentType)) {
        await api.cancelCicyReply(agentId);
      } else {
        await api.sendKeys(agentId, 'Escape');
      }
      setBusy(false); // reflect at once; the entry check re-locks if still tearing down
    } catch (e: any) {
      setVoiceError(t('chat.stopFailed', { error: String(e?.message ?? e) }));
    }
  };

  // Each finalized live-recording turn → send to the agent. The first turn of a
  // session is prefixed so the agent knows to act as a quiet meeting recorder.
  const handleLiveTurn = (text: string) => {
    if (!meetingPrimedRef.current) {
      meetingPrimedRef.current = true;
      submit(`${t('meeting.assistantPrime')}\n\n${text}`);
    } else {
      submit(text);
    }
  };

  const startRecording = () => {
    meetingPrimedRef.current = false;
    Keyboard.dismiss();
    setRecording(true);
  };

  // cicy-type agents run headless (no ttyd pane) — no terminal to open. Every
  // other agent gets the terminal button in the header (full-screen webview on
  // the team server's gotty page). Hidden until the type is actually known —
  // defaulting to visible flashed the button on cicy agents while /api/panes
  // was still loading.
  const hasTerminal = !!agentMeta.agentType && !isHeadlessCicyAgent(agentMeta.agentType);
  const displayTitle = agentMeta.title || agentId;
  const [renameOpen, setRenameOpen] = useState(false);
  // One tray notification per prompt: "replying…" now, "finished" when the
  // reply ends (WS event here, or the tracker's own polling once we leave).
  const notifySent = useCallback((body: string) => {
    if (/^\/\w+(\s|$)/.test(body)) return; // slash commands have no reply
    const ref = replyRefFor(agentId, agentMeta.title || agentId, body);
    if (ref) trackReply(ref);
  }, [agentId, agentMeta.title]);

  const openTerminal = () =>
    router.push({
      pathname: '/terminal/[agentId]',
      params: { agentId, title: displayTitle, agentType: agentMeta.agentType ?? '' },
    });

  return (
    <Screen>
      {/* ─── Header: back / avatar + title. Hidden inside Telegram, which
          provides its own back button + title bar. ─── */}
      {!inTg && (
      <View style={[styles.navRow, { borderBottomColor: theme.border }]}>
        <PressableScale onPress={goBack} haptic scaleTo={0.94} style={styles.backBtn} hitSlop={6}>
          <Ionicons name="chevron-back" size={26} color={theme.text} />
        </PressableScale>
        <AgentAvatar agentType={agentMeta.agentType} title={displayTitle} size={40} />
        {/* Title over one tight status line (dot · state · id · machine). Tap
            anywhere on the block → rename (small pencil marks it editable). */}
        <PressableScale onPress={() => setRenameOpen(true)} haptic scaleTo={0.98} style={styles.headerInfo} hitSlop={4}>
          <View style={styles.headerTitleRow}>
            <Text variant="h3" numberOfLines={1} style={{ flexShrink: 1 }}>
              {displayTitle}
            </Text>
            <Ionicons name="pencil" size={12} color={theme.textFaint} />
          </View>
          <View style={styles.headerSubRow}>
            <View style={[styles.statusDot, { backgroundColor: busy ? theme.warn : theme.ok }]} />
            <Text variant="caption" tone="muted" numberOfLines={1} style={{ flexShrink: 1 }}>
              {busy ? t('chat.statusWorking') : t('chat.statusIdle')}
              {' · '}
              {agentId}
              {agentMeta.machineLabel ? ` · ${agentMeta.machineLabel}` : ''}
            </Text>
          </View>
        </PressableScale>
        {modelInfo && (
          <PressableScale
            onPress={() => setModelSheetOpen(true)}
            haptic
            scaleTo={0.94}
            style={[styles.modelBtn, { borderColor: theme.border, backgroundColor: theme.surface }]}
            hitSlop={6}
          >
            <Ionicons name="hardware-chip-outline" size={13} color={theme.textMuted} />
            <Text variant="caption" numberOfLines={1} style={{ color: theme.textMuted, maxWidth: 92 }}>
              {modelLabel(modelInfo.current || modelInfo.effective)}
            </Text>
          </PressableScale>
        )}
        {hasTerminal && (
          <PressableScale onPress={openTerminal} haptic scaleTo={0.94} style={styles.termBtn} hitSlop={6}>
            <Ionicons name="terminal-outline" size={22} color={theme.text} />
          </PressableScale>
        )}
      </View>
      )}

      {/* Model picker — grouped by provider so the供应商 (section header) and the
          模型 (rows) read as two distinct levels, not one flat mixed list. */}
      <Modal visible={modelSheetOpen} transparent animationType="fade" onRequestClose={() => setModelSheetOpen(false)}>
        <Pressable style={styles.modelBackdrop} onPress={() => setModelSheetOpen(false)}>
          <View style={[styles.modelSheet, { backgroundColor: theme.bg, borderColor: theme.border }]}>
            <Text variant="caption" tone="faint" style={{ paddingHorizontal: spacing.md, paddingBottom: spacing.xs }}>
              {t('chat.modelPickerTitle')}
            </Text>
            {/* Self-host catalogs can be dozens of models — scroll inside the
                sheet instead of overflowing the screen. */}
            <ScrollView style={styles.modelList} bounces={false}>
              {/* Platform default — clears the override. */}
              {(() => {
                const active = !(modelInfo?.current ?? '');
                return (
                  <PressableScale
                    onPress={() => void pickModel('', '')}
                    scaleTo={0.98}
                    disabled={modelSaving}
                    style={styles.modelRow}
                  >
                    <Text variant="body" style={{ flex: 1, color: active ? theme.accent : theme.text }}>
                      {t('chat.modelDefault', { model: modelLabel(modelInfo?.effective || '') })}
                    </Text>
                    {active ? <Ionicons name="checkmark" size={18} color={theme.accent} /> : null}
                  </PressableScale>
                );
              })()}
              {(modelInfo?.providers ?? []).map((prov) => (
                <View key={prov.key} style={styles.modelGroup}>
                  {/* 供应商 header — a filled band so the section anchor reads
                      LOUDER than its model rows. label + protocol badge
                      (Claude/OpenAI) disambiguates two same-label providers.
                      Mirrors cicy-code's provider select "label · key · protocol". */}
                  <View style={[styles.modelProviderHeader, { backgroundColor: theme.surface }]}>
                    <Ionicons name="cube-outline" size={13} color={theme.textMuted} />
                    <Text variant="caption" style={{ color: theme.text, fontWeight: '600', letterSpacing: 0.6 }}>
                      {prov.label.toUpperCase()}
                    </Text>
                    {protocolLabel(prov.protocol) ? (
                      <View style={[styles.modelProtoBadge, { borderColor: theme.border, backgroundColor: theme.bg }]}>
                        <Text variant="caption" style={{ color: theme.textMuted, fontSize: 10, fontWeight: '600' }}>
                          {protocolLabel(prov.protocol)}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                  {/* model rows — indented under a left rail so they read as
                      children of the provider band above. */}
                  <View style={[styles.modelGroupBody, { borderLeftColor: theme.border }]}>
                    {prov.models.map((m) => {
                      // With a gateway override, a model is "active" only under its
                      // selected provider; cloud tenants match on model alone.
                      const active =
                        (modelInfo?.current ?? '') === m &&
                        (!modelInfo?.useCustomGateway || (modelInfo?.currentProvider ?? '') === prov.key);
                      return (
                        <PressableScale
                          key={`${prov.key}:${m}`}
                          onPress={() => void pickModel(prov.key, m)}
                          scaleTo={0.98}
                          disabled={modelSaving}
                          style={styles.modelRow}
                        >
                          {active ? (
                            <View style={[styles.modelActiveDot, { backgroundColor: theme.accent }]} />
                          ) : (
                            <View style={styles.modelActiveDot} />
                          )}
                          <Text variant="body" style={{ flex: 1, color: active ? theme.accent : theme.text }}>
                            {modelLabel(m)}
                          </Text>
                          {active ? <Ionicons name="checkmark" size={18} color={theme.accent} /> : null}
                        </PressableScale>
                      );
                    })}
                  </View>
                </View>
              ))}
            </ScrollView>
          </View>
        </Pressable>
      </Modal>

      <KeyboardAvoidingView style={{ flex: 1 }} behavior="padding" keyboardVerticalOffset={0}>
        <View style={{ flex: 1, backgroundColor: theme.bg }}>
          <HistoryView agentId={agentId} pending={pending} onReplyInFlight={() => { setBusyKnown(true); setBusy(true); }} onReplyDone={() => { setBusyKnown(true); setBusy(false); if (serverUrl) markReplyDone(serverUrl, agentId); }} agentType={agentMeta.agentType} busy={busy} />
          {/* Telegram hides our header (native back bar instead) — the terminal
              entry floats over the top-right corner of the history there. */}
          {inTg && hasTerminal && (
            <PressableScale
              onPress={openTerminal}
              haptic
              scaleTo={0.94}
              style={[styles.tgTermBtn, { backgroundColor: theme.surface, borderColor: theme.border }]}
            >
              <Ionicons name="terminal-outline" size={20} color={theme.text} />
            </PressableScale>
          )}
        </View>

        {voiceError ? (
          <View style={[styles.errorRow, { backgroundColor: theme.bg, borderTopColor: theme.border }]}>
            <Text variant="caption" tone="danger" numberOfLines={2}>
              {voiceError}
            </Text>
            <PressableScale onPress={() => setVoiceError(null)} hitSlop={8}>
              <Ionicons name="close" size={16} color={theme.textMuted} />
            </PressableScale>
          </View>
        ) : null}

        <View
          style={[
            styles.composer,
            {
              backgroundColor: theme.bg,
              borderTopColor: theme.border,
              paddingBottom: keyboardShown
                ? (Platform.OS === 'ios' ? 45 : spacing.lg + 18)
                : spacing.lg,
            },
          ]}
        >
          {recording ? (
            <LiveRecordBar
              agentTitle={displayTitle}
              onTurn={handleLiveTurn}
              onClose={() => setRecording(false)}
              onError={(m) => setVoiceError(m)}
            />
          ) : (
          <>
          {/* Queued messages (busy period) — auto-flushed once the reply ends. */}
          {queue.length > 0 && (
            <View style={styles.queueBox}>
              <Text variant="caption" tone="faint">
                {t('chat.queuedHeader', { n: queue.length })}
              </Text>
              {queue.map((q) => (
                <View key={q.id} style={[styles.queueItem, { backgroundColor: theme.surface, borderColor: theme.border }]}>
                  <Text variant="caption" tone="muted" numberOfLines={2} style={{ flex: 1 }}>
                    {q.text}
                  </Text>
                  <PressableScale onPress={() => setQueue((prev) => prev.filter((x) => x.id !== q.id))} hitSlop={6}>
                    <Ionicons name="close" size={14} color={theme.textFaint} />
                  </PressableScale>
                </View>
              ))}
            </View>
          )}
          {/* Attachments auto-send on pick; while uploading they show here as
              loading cards (spinner, dimmed thumb) — not removable chips waiting
              for a manual send. Cleared the moment the message goes out. */}
          {attachments.length > 0 && (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={styles.chipsRow}
            >
              {attachments.map((a) => (
                <View key={a.key} style={[styles.chip, { backgroundColor: theme.surface, borderColor: theme.border }]}>
                  {a.kind === 'image' || a.kind === 'video' ? (
                    <View style={styles.chipThumb}>
                      <Image source={{ uri: a.uri }} style={[StyleSheet.absoluteFill as any, { opacity: 0.5 }]} />
                      <View style={styles.chipSpinner}>
                        <ActivityIndicator size="small" color="#fff" />
                      </View>
                    </View>
                  ) : (
                    <View style={styles.chipThumb}>
                      <ActivityIndicator size="small" color={theme.textMuted} />
                    </View>
                  )}
                  <Text variant="caption" numberOfLines={1} style={styles.chipName}>
                    {a.name}
                  </Text>
                  <Text variant="caption" tone="faint">
                    {t('attach.uploading')}
                  </Text>
                </View>
              ))}
            </ScrollView>
          )}

          <View style={styles.composerRow}>
            {/* Unified one-pill composer (text ⇄ hold-to-talk, camera straight
                to photo/video capture, ⊕ = attach sheet). */}
            <Composer
              value={input}
              onChangeText={setInput}
              onSubmit={() => void send()}
              onTranscript={(txt) => void submit(txt)}
              onPickAttachments={(atts) => void sendAttachments(atts)}
              onError={(m) => setVoiceError(m)}
              disabled={false}
              sending={sending}
              busy={busy}
              onStop={() => { void stopGeneration(); }}
            />

            {/* Live recording — continuous on-device dictation that auto-sends
                each turn to the agent (the in-conversation meeting assistant).
                Opt-in via the drawer settings switch; hidden by default. */}
            {!IS_WEB && liveRecordEnabled && (
              <PressableScale
                onPress={startRecording}
                haptic
                scaleTo={0.94}
                disabled={sending}
                style={[styles.modeToggle, { backgroundColor: theme.surface, borderColor: theme.border }]}
              >
                <MaterialCommunityIcons name="account-voice" size={22} color={theme.text} />
              </PressableScale>
            )}
          </View>
          </>
          )}
        </View>
      </KeyboardAvoidingView>
      <AgentTitleModal
        open={renameOpen}
        agentId={agentId}
        title={displayTitle}
        agentType={agentMeta.agentType}
        onClose={() => setRenameOpen(false)}
        onSaved={(title) => setAgentMeta((m) => ({ ...m, title }))}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  queueBox: { gap: 6, paddingHorizontal: spacing.md, paddingTop: spacing.sm },
  queueItem: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.sm,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
  },
  busyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
  },
  stopBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.md,
    paddingVertical: 4,
  },
  navRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingLeft: spacing.xs,
    paddingRight: spacing.lg,
    paddingVertical: spacing.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  backBtn: {
    width: 40,
    height: 40,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 20,
  },
  headerInfo: {
    flex: 1,
    justifyContent: 'center',
    gap: 1,
  },
  headerTitleRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  idChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
  },
  headerSubRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  statusDot: { width: 7, height: 7, borderRadius: 4 },
  termBtn: {
    width: 40,
    height: 40,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 20,
  },
  tgTermBtn: {
    position: 'absolute',
    top: spacing.sm,
    right: spacing.md,
    width: 38,
    height: 38,
    borderRadius: 19,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  errorRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  composer: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
    paddingBottom: spacing.lg,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  composerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  chipsRow: {
    flexDirection: 'row',
    gap: spacing.sm,
    paddingBottom: spacing.sm,
    paddingHorizontal: 2,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    maxWidth: 180,
    paddingLeft: 6,
    paddingRight: spacing.sm,
    paddingVertical: 4,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
  },
  chipThumb: {
    width: 28,
    height: 28,
    borderRadius: 6,
    overflow: 'hidden',
    backgroundColor: '#000',
    alignItems: 'center',
    justifyContent: 'center',
  },
  chipSpinner: { ...StyleSheet.absoluteFillObject, alignItems: 'center', justifyContent: 'center' },
  videoBadge: {
    width: 18,
    height: 18,
    borderRadius: 9,
    backgroundColor: 'rgba(0,0,0,0.5)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  chipName: {
    flexShrink: 1,
  },
  modeToggle: {
    width: 44,
    height: 44,
    borderRadius: 22,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modelBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.sm,
    paddingVertical: 5,
  },
  modelBackdrop: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.4)' },
  modelSheet: {
    borderTopLeftRadius: radius.lg,
    borderTopRightRadius: radius.lg,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: spacing.md,
    paddingHorizontal: spacing.md,
    paddingBottom: spacing['2xl'],
  },
  modelGroup: { marginTop: spacing.sm },
  modelProviderHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    borderRadius: radius.sm,
    marginHorizontal: spacing.xs,
  },
  modelProtoBadge: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
  },
  modelGroupBody: {
    marginLeft: spacing.lg,
    borderLeftWidth: 2,
    paddingLeft: spacing.xs,
  },
  modelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingVertical: spacing.sm + 2,
    paddingHorizontal: spacing.md,
  },
  // Small leading dot column keeps model labels aligned whether active or not.
  modelActiveDot: { width: 6, height: 6, borderRadius: 3 },
  // Cap the picker so big self-host catalogs scroll instead of covering the screen.
  modelList: { maxHeight: 380 },
});
