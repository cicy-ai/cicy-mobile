// Copyright 2026 CiCy AI
// SPDX-License-Identifier: Apache-2.0

// Home — the fleet at a glance.
//
// The account's machines are still here, but they are no longer the point of
// the screen. People open the app to reach an AGENT: the one that is working
// right now, or the one they were just talking to. Those used to sit three
// taps down (machine → project → agent → chat) behind lists that all looked
// the same. So this screen answers, in order:
//
//   1. what is working right now, on any machine      → one tap into its chat
//   2. what did I use last                            → one tap into its chat
//   3. where is everything else                       → search, or a machine
//
// Everything on it comes from the hub directory the store already keeps fresh
// (`/api/instances` carries each node's agent snapshot), so it costs no extra
// request and works before any machine has been opened.

import { Ionicons } from '@expo/vector-icons';
import { router } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Platform, RefreshControl, ScrollView, StyleSheet, TextInput, View } from 'react-native';

import { AgentAvatar } from '@/src/components/AgentAvatar';
import { Button } from '@/src/components/Button';
import { PressableScale } from '@/src/components/PressableScale';
import { Screen } from '@/src/components/Screen';
import { StatusDot } from '@/src/components/StatusDot';
import { TeamAvatar } from '@/src/components/TeamAvatar';
import { TeamDrawer } from '@/src/components/TeamDrawer';
import { Text } from '@/src/components/Text';
import { isReachableInstance, type HubInstance } from '@/src/api/hubAuth';
import { dismissBootSplash } from '@/src/lib/bootSplash';
import { useRecentStore } from '@/src/lib/recentAgents';
import { useAuthStore } from '@/src/store/auth';
import { radius, spacing, useTheme } from '@/src/theme';

// 2 = openable (its tunnel answers), 1 = the node holds a hub socket but its
// tunnel is down (opening it gives 503), 0 = offline.
function rank(i: HubInstance): number {
  if (i.proxyAvailable) return 2;
  if (i.online) return 1;
  return 0;
}

/** One agent of one machine, flattened out of the hub directory. */
type FleetAgent = {
  key: string;
  teamId: string;
  machine: string;
  agentId: string;
  title: string;
  agentType: string;
  working: boolean;
  /** What it was last asked — shown while it works. */
  question: string;
  /** How it last answered — shown once it is idle. */
  answer: string;
  usedAt: number;
};

const RECENT_MAX = 6;

const oneLine = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').trim();

export default function Home() {
  const { t } = useTranslation();
  const theme = useTheme();
  const session = useAuthStore((s) => s.session);
  const userEmail = useAuthStore((s) => s.userEmail);
  const instances = useAuthStore((s) => s.instances);
  const loading = useAuthStore((s) => s.instancesLoading);
  const error = useAuthStore((s) => s.instancesError);
  const syncInstances = useAuthStore((s) => s.syncInstances);
  const teams = useAuthStore((s) => s.teams);
  const switchTeam = useAuthStore((s) => s.switchTeam);
  const recentByTeam = useRecentStore((s) => s.byTeam);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [query, setQuery] = useState('');

  useEffect(() => {
    dismissBootSplash();
  }, []);

  // Signed out (token revoked elsewhere, or logout) → back through the gate.
  useEffect(() => {
    if (!session) router.replace('/');
  }, [session]);

  // Unreachable machines (offline, or online with the tunnel down) are left
  // out entirely — every row shown can be opened.
  const machines = useMemo(
    () => instances.filter(isReachableInstance).sort((a, b) => rank(b) - rank(a) || a.name.localeCompare(b.name)),
    [instances],
  );

  const fleet = useMemo<FleetAgent[]>(() => {
    const out: FleetAgent[] = [];
    for (const m of machines) {
      const teamId = `inst:${m.instanceId}`;
      const used = recentByTeam[teamId] ?? {};
      for (const a of m.agents ?? []) {
        const agentId = String(a.agentId || '').split(':')[0];
        if (!agentId) continue;
        out.push({
          key: `${teamId}|${agentId}`,
          teamId,
          machine: m.name,
          agentId,
          title: oneLine(a.title) || agentId,
          agentType: String(a.agentType || ''),
          working: !!a.working,
          question: oneLine(a.latestQuestion),
          answer: oneLine(a.latestResponse),
          usedAt: used[agentId] ?? 0,
        });
      }
    }
    return out;
  }, [machines, recentByTeam]);

  const working = useMemo(() => fleet.filter((a) => a.working), [fleet]);
  const recent = useMemo(
    () => fleet.filter((a) => a.usedAt > 0 && !a.working).sort((a, b) => b.usedAt - a.usedAt).slice(0, RECENT_MAX),
    [fleet],
  );

  const q = query.trim().toLowerCase();
  const found = useMemo(() => {
    if (!q) return null;
    return {
      agents: fleet
        .filter((a) => `${a.title} ${a.agentId} ${a.machine}`.toLowerCase().includes(q))
        .sort((a, b) => Number(b.working) - Number(a.working) || b.usedAt - a.usedAt),
      machines: machines.filter((m) => m.name.toLowerCase().includes(q)),
    };
  }, [q, fleet, machines]);

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    await syncInstances();
    setRefreshing(false);
  }, [syncInstances]);

  // switchTeam is async — one navigation per tap, however fast the taps come.
  const busyRef = useRef(false);
  const go = useCallback(
    async (teamId: string, then: () => void) => {
      if (busyRef.current || !teams.some((tm) => tm.id === teamId)) return;
      busyRef.current = true;
      try {
        if (useAuthStore.getState().currentTeamId !== teamId) await switchTeam(teamId);
        then();
      } finally {
        setTimeout(() => { busyRef.current = false; }, 600);
      }
    },
    [teams, switchTeam],
  );
  const openMachine = useCallback((m: HubInstance) => void go(`inst:${m.instanceId}`, () => router.push('/agents')), [go]);
  const openAgent = useCallback(
    (a: FleetAgent) =>
      void go(a.teamId, () =>
        router.push({
          pathname: '/chat/[agentId]',
          params: { agentId: a.agentId, title: a.title, agentType: a.agentType, machineLabel: a.machine },
        }),
      ),
    [go],
  );

  // ── pieces ────────────────────────────────────────────────────────────────

  const sectionTitle = (label: string, count?: number) => (
    <View style={styles.sectionHead}>
      <Text variant="caption" style={{ color: theme.textMuted, fontWeight: '600' }}>
        {label}
      </Text>
      {count != null ? (
        <Text variant="caption" tone="faint" style={styles.num}>
          {count}
        </Text>
      ) : null}
    </View>
  );

  // The one loud thing on the screen: an agent that is working right now.
  const liveCard = (a: FleetAgent) => (
    <PressableScale
      key={a.key}
      onPress={() => openAgent(a)}
      haptic
      scaleTo={0.98}
      style={[styles.live, { backgroundColor: theme.surface, borderColor: theme.border }]}
    >
      <View style={[styles.liveRail, { backgroundColor: theme.warn }]} />
      <AgentAvatar agentType={a.agentType} title={a.title} size={40} bordered={false} />
      <View style={styles.rowText}>
        <View style={styles.liveTop}>
          <Text variant="bodyMedium" numberOfLines={1} style={{ flexShrink: 1, fontWeight: '600' }}>
            {a.title}
          </Text>
          <StatusDot tone="warn" pulse size={7} />
        </View>
        <Text variant="caption" tone="muted" numberOfLines={2}>
          {a.question || t('home.workingNow')}
        </Text>
        <Text variant="caption" tone="faint" numberOfLines={1} style={{ marginTop: 2 }}>
          {a.machine}
        </Text>
      </View>
    </PressableScale>
  );

  const agentRow = (a: FleetAgent, last: boolean) => (
    <PressableScale key={a.key} onPress={() => openAgent(a)} haptic scaleTo={0.99} style={styles.row}>
      <AgentAvatar agentType={a.agentType} title={a.title} size={38} bordered={false} />
      <View style={[styles.rowBody, !last && { borderBottomColor: theme.border, borderBottomWidth: StyleSheet.hairlineWidth }]}>
        <View style={styles.rowText}>
          <View style={styles.liveTop}>
            <Text variant="bodyMedium" numberOfLines={1} style={{ flexShrink: 1 }}>
              {a.title}
            </Text>
            {a.working ? <StatusDot tone="warn" pulse size={7} /> : null}
          </View>
          <Text variant="caption" tone="faint" numberOfLines={1}>
            {(a.working ? a.question : a.answer) || a.agentId}
          </Text>
        </View>
        <Text variant="caption" tone="faint" numberOfLines={1} style={styles.rowAside}>
          {a.machine}
        </Text>
      </View>
    </PressableScale>
  );

  const machineRow = (m: HubInstance, last: boolean) => {
    const agents = m.agents ?? [];
    const busy = agents.filter((a) => a.working).length;
    const res = m.resources || null;
    const pct = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null);
    const cpu = pct(res?.cpu_usage_pct);
    const mem = pct(res?.mem_usage_pct);
    return (
      <PressableScale key={m.instanceId} onPress={() => openMachine(m)} haptic scaleTo={0.99} style={styles.row}>
        <TeamAvatar id={m.instanceId} title={m.name} size={38} />
        <View style={[styles.rowBody, !last && { borderBottomColor: theme.border, borderBottomWidth: StyleSheet.hairlineWidth }]}>
          <View style={styles.rowText}>
            <Text variant="bodyMedium" numberOfLines={1}>
              {m.name}
            </Text>
            <Text variant="caption" tone="faint" numberOfLines={1}>
              {agents.length ? t('machines.agents', { count: agents.length }) : t('machines.noAgents')}
              {busy ? `，${t('home.busyCount', { count: busy })}` : ''}
            </Text>
          </View>
          {cpu != null || mem != null ? (
            <View style={styles.meters}>
              {cpu != null ? <Meter label="CPU" value={cpu} /> : null}
              {mem != null ? <Meter label={t('home.mem')} value={mem} /> : null}
            </View>
          ) : null}
          <Ionicons name="chevron-forward" size={16} color={theme.textFaint} />
        </View>
      </PressableScale>
    );
  };

  const group = (children: React.ReactNode) => (
    <View style={[styles.group, { backgroundColor: theme.surface, borderColor: theme.border }]}>{children}</View>
  );

  const header = (
    <View style={styles.header}>
      <View style={{ flex: 1 }}>
        <Text variant="display" numberOfLines={1}>
          CiCy
        </Text>
        <Text variant="callout" tone="muted" numberOfLines={1} style={{ marginTop: 2 }}>
          {machines.length
            ? working.length
              ? t('home.summaryBusy', { machines: machines.length, working: working.length })
              : t('home.summaryIdle', { machines: machines.length })
            : userEmail || ''}
        </Text>
      </View>
      <PressableScale
        onPress={() => setDrawerOpen(true)}
        haptic
        scaleTo={0.92}
        hitSlop={10}
        style={[styles.menuBtn, { backgroundColor: theme.surface, borderColor: theme.border }]}
      >
        <Ionicons name="person-outline" size={19} color={theme.text} />
      </PressableScale>
    </View>
  );

  const search = (
    <View style={[styles.search, { backgroundColor: theme.surfaceMuted }]}>
      <Ionicons name="search" size={17} color={theme.textFaint} />
      <TextInput
        value={query}
        onChangeText={setQuery}
        placeholder={t('home.search')}
        placeholderTextColor={theme.textFaint}
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="search"
        style={[styles.searchInput, { color: theme.text }, Platform.OS === 'web' ? ({ outlineStyle: 'none' } as object) : null]}
      />
      {query ? (
        <PressableScale onPress={() => setQuery('')} hitSlop={10} haptic={false}>
          <Ionicons name="close-circle" size={17} color={theme.textFaint} />
        </PressableScale>
      ) : null}
    </View>
  );

  let body: React.ReactNode;
  if (machines.length === 0) {
    body = (
      <View style={styles.empty}>
        <Ionicons name={error ? 'cloud-offline-outline' : 'hardware-chip-outline'} size={44} color={theme.textFaint} />
        <Text variant="title" style={{ marginTop: spacing.md, textAlign: 'center' }}>
          {error ? t('machines.errorTitle') : loading ? '' : t('machines.emptyTitle')}
        </Text>
        <Text variant="callout" tone="muted" style={{ marginTop: spacing.sm, textAlign: 'center' }}>
          {error ? (error === 'unauthorized' ? t('machines.sessionLost') : error) : t('machines.emptyHint')}
        </Text>
        <View style={{ height: spacing.xl }} />
        <Button title={t('machines.refresh')} onPress={() => void onRefresh()} loading={loading && !refreshing} />
      </View>
    );
  } else if (found) {
    body =
      found.agents.length + found.machines.length === 0 ? (
        <View style={styles.empty}>
          <Text variant="callout" tone="muted" style={{ textAlign: 'center' }}>
            {t('home.noMatch', { query: query.trim() })}
          </Text>
        </View>
      ) : (
        <>
          {found.agents.length ? (
            <>
              {sectionTitle('Agent', found.agents.length)}
              {group(found.agents.map((a, i) => agentRow(a, i === found.agents.length - 1)))}
            </>
          ) : null}
          {found.machines.length ? (
            <>
              {sectionTitle(t('home.machines'), found.machines.length)}
              {group(found.machines.map((m, i) => machineRow(m, i === found.machines.length - 1)))}
            </>
          ) : null}
        </>
      );
  } else {
    body = (
      <>
        {working.length ? (
          <>
            {sectionTitle(t('home.working'), working.length)}
            <View style={{ gap: spacing.sm }}>{working.map(liveCard)}</View>
          </>
        ) : null}
        {recent.length ? (
          <>
            {sectionTitle(t('home.recent'))}
            {group(recent.map((a, i) => agentRow(a, i === recent.length - 1)))}
          </>
        ) : null}
        {sectionTitle(t('home.machines'), machines.length)}
        {group(machines.map((m, i) => machineRow(m, i === machines.length - 1)))}
      </>
    );
  }

  return (
    <Screen>
      <ScrollView
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={theme.textMuted} />}
      >
        {header}
        {machines.length ? search : null}
        {body}
      </ScrollView>
      <TeamDrawer open={drawerOpen} onClose={() => setDrawerOpen(false)} />
    </Screen>
  );
}

// A load figure with a bar under it — colour only when it is worth a look.
function Meter({ label, value }: { label: string; value: number }) {
  const theme = useTheme();
  const tone = value >= 90 ? theme.danger : value >= 70 ? theme.warn : theme.textFaint;
  return (
    <View style={styles.meter}>
      <Text variant="caption" style={[styles.num, { color: value >= 70 ? tone : theme.textMuted, fontSize: 11, lineHeight: 14 }]}>
        {label} {value}%
      </Text>
      <View style={[styles.meterTrack, { backgroundColor: theme.surfaceMuted }]}>
        <View style={[styles.meterFill, { width: `${Math.max(4, Math.min(100, value))}%`, backgroundColor: tone }]} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  content: { flexGrow: 1, paddingHorizontal: spacing.lg, paddingBottom: spacing['3xl'] },
  header: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, paddingTop: spacing.md, paddingBottom: spacing.lg },
  menuBtn: {
    width: 40,
    height: 40,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  search: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    height: 42,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
  },
  searchInput: { flex: 1, fontSize: 16, paddingVertical: 0 },
  sectionHead: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: 6,
    marginTop: spacing.xl,
    marginBottom: spacing.sm,
    paddingHorizontal: 2,
  },
  num: { fontVariant: ['tabular-nums'] },
  live: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingVertical: spacing.md,
    paddingRight: spacing.lg,
    paddingLeft: spacing.lg + 2,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  liveRail: { position: 'absolute', left: 0, top: 0, bottom: 0, width: 4 },
  liveTop: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  group: { borderRadius: radius.lg, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, paddingLeft: spacing.md },
  rowBody: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    minHeight: 62,
    paddingVertical: spacing.sm + 2,
    paddingRight: spacing.md,
  },
  rowText: { flex: 1, gap: 1 },
  rowAside: { maxWidth: 96, textAlign: 'right' },
  meters: { gap: 5, alignItems: 'flex-end' },
  meter: { width: 78, gap: 3 },
  meterTrack: { height: 3, borderRadius: 2, overflow: 'hidden' },
  meterFill: { height: 3, borderRadius: 2 },
  empty: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: spacing.xl, paddingVertical: spacing['3xl'] },
});
