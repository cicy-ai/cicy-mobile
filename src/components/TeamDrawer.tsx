// Copyright 2026 CiCy AI
// SPDX-License-Identifier: Apache-2.0

import Constants from 'expo-constants';
import { router, usePathname } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Animated,
  Dimensions,
  Easing,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Ionicons } from '@expo/vector-icons';

import { AccountSwitcher } from './AccountSwitcher';
import { ConfirmModal } from './ConfirmModal';
import { PressableScale } from './PressableScale';
import { StatusDot } from './StatusDot';
import { TeamAvatar } from './TeamAvatar';
import { Text } from './Text';
import { runningOtaLabel } from '@/src/lib/otaInfo';
import { useAuthStore, type Team } from '@/src/store/auth';
import { radius, spacing, useTheme } from '@/src/theme';

type Props = {
  open: boolean;
  onClose: () => void;
};

const DRAWER_W = Math.min(320, Dimensions.get('window').width * 0.84);

export function TeamDrawer({ open, onClose }: Props) {
  const pathname = usePathname();
  const { t } = useTranslation();
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  // expoConfig.version is correct in BOTH contexts now: embedded bundles get
  // it from the release CI's sync-version, OTA bundles from the ota workflow
  // syncing to the newest v* tag before export. (SDK 55 expo-constants has NO
  // native version field — Constants.nativeApplicationVersion was a phantom
  // that read undefined; the real one lives in expo-application, a native
  // module we can't ship over the air.)
  const appVersion = Constants.expoConfig?.version ?? '';
  // Running OTA label (e.g. "u202607055") — identifies exactly which hot
  // update this session runs; empty on the APK-embedded bundle.
  const otaLabel = runningOtaLabel();
  const buildNo =
    Constants.expoConfig?.android?.versionCode ?? Constants.expoConfig?.ios?.buildNumber ?? null;
  const teams = useAuthStore((s) => s.teams);
  const currentTeamId = useAuthStore((s) => s.currentTeamId);
  const switchTeam = useAuthStore((s) => s.switchTeam);
  const removeTeam = useAuthStore((s) => s.removeTeam);
  const session = useAuthStore((s) => s.session);
  const userEmail = useAuthStore((s) => s.userEmail);
  const [switcherOpen, setSwitcherOpen] = useState(false);

  // Hub machines first (online ones on top, as the store sorts them), then
  // QR-scanned customs in the order they were added.
  const groupRank = (tm: Team) => (tm.kind === 'hub' ? 0 : 1);
  const ordered = [...teams].sort((a, b) => {
    const r = groupRank(a) - groupRank(b);
    if (r) return r;
    if (a.kind === 'hub' && b.kind === 'hub') return 0; // keep store order
    return a.addedAt - b.addedAt;
  });

  const tx = useRef(new Animated.Value(-DRAWER_W)).current;
  const scrimOpacity = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    // react-native-web has no native animation driver — useNativeDriver:true
    // there silently no-ops the transform, leaving the drawer parked off-screen
    // (the "drawer won't open" bug). Use the JS driver on web.
    const useNativeDriver = Platform.OS !== 'web';
    Animated.parallel([
      Animated.timing(tx, {
        toValue: open ? 0 : -DRAWER_W,
        duration: open ? 240 : 180,
        easing: Easing.out(Easing.cubic),
        useNativeDriver,
      }),
      Animated.timing(scrimOpacity, {
        toValue: open ? 0.5 : 0,
        duration: open ? 240 : 180,
        easing: Easing.out(Easing.cubic),
        useNativeDriver,
      }),
    ]).start();
  }, [open, tx, scrimOpacity]);

  async function onPickTeam(team: Team) {
    if (team.id !== currentTeamId) await switchTeam(team.id);
    onClose();
    // Teams are the secondary stack. Picking one from the Hub's drawer steps
    // into it; from the teams screen itself this is a no-op (already there).
    // …and from anywhere deeper (a project) it pops back to that list instead
    // of pushing a second one on top. Only the machine list has no agents
    // screen beneath it, so there it is a plain push.
    if (pathname === '/machines') router.push('/agents');
    else router.dismissTo('/agents');
  }

  // Long-press a team → in-app confirm overlay (RN-web's Alert.alert with
  // buttons is a no-op, so a real modal is the only cross-platform way).
  const [confirmTeam, setConfirmTeam] = useState<Team | null>(null);

  async function onConfirmRemove() {
    const team = confirmTeam;
    setConfirmTeam(null);
    if (!team) return;
    await removeTeam(team.id);
    const remaining = useAuthStore.getState().teams;
    onClose();
    if (remaining.length === 0) {
      setTimeout(() => router.replace('/'), 50);
    }
  }

  return (
    <Modal visible={open} transparent animationType="none" onRequestClose={onClose}>
      <View style={StyleSheet.absoluteFillObject}>
        <Animated.View
          style={[StyleSheet.absoluteFillObject, { backgroundColor: '#000', opacity: scrimOpacity }]}
        >
          <Pressable style={StyleSheet.absoluteFillObject} onPress={onClose} />
        </Animated.View>

        <Animated.View
          style={[
            styles.drawer,
            {
              backgroundColor: theme.bg,
              borderRightColor: theme.border,
              paddingTop: insets.top + spacing.lg,
              paddingBottom: insets.bottom + spacing.md,
              transform: [{ translateX: tx }],
            },
          ]}
        >
          <View style={styles.headerRow}>
            <View style={{ flex: 1 }}>
              <Text variant="title">{t('teams.drawerTitle')}</Text>
              <Text variant="caption" tone="muted" style={{ marginTop: 2 }}>
                {t('teams.drawerSubtitle', { count: teams.length })}
              </Text>
            </View>
            {/* Scan-to-add lives here now (home header's right button is ⊕). */}
            <PressableScale
              onPress={() => {
                onClose();
                setTimeout(() => router.push('/scan'), 80);
              }}
              haptic
              scaleTo={0.94}
              hitSlop={8}
              style={[styles.scanBtn, { backgroundColor: theme.surface, borderColor: theme.border }]}
            >
              <Ionicons name="scan-outline" size={20} color={theme.text} />
            </PressableScale>
          </View>

          <ScrollView style={{ flex: 1 }} contentContainerStyle={styles.list}>
            {/* All machines — the hub directory this account's teams come from. */}
            {session ? (
              <PressableScale
                onPress={() => {
                  onClose();
                  // dismissTo, not navigate: navigate PUSHES a second machine
                  // list on top (machines → agents → machines → agents …), so
                  // every round trip added two screens that back then had to
                  // unwind one by one. This pops back to the list underneath
                  // (or swaps this screen for it when there is none).
                  setTimeout(() => router.dismissTo('/machines'), 80);
                }}
                haptic
                scaleTo={0.97}
                style={styles.teamRow}
              >
                <View style={[styles.hubIcon, { backgroundColor: theme.accent, borderColor: theme.border }]}>
                  <Ionicons name="hardware-chip-outline" size={20} color={theme.accentText} />
                </View>
                <View style={{ flex: 1, gap: 2 }}>
                  <Text variant="callout" numberOfLines={1}>
                    {t('machines.title')}
                  </Text>
                  <Text variant="caption" tone="faint" numberOfLines={1}>
                    {t('machines.drawerHint', { count: teams.filter((tm) => tm.kind === 'hub').length })}
                  </Text>
                </View>
                <Ionicons name="chevron-forward" size={16} color={theme.textFaint} />
              </PressableScale>
            ) : (
              <PressableScale
                onPress={() => {
                  onClose();
                  setTimeout(() => router.push('/login'), 80);
                }}
                haptic
                scaleTo={0.97}
                style={styles.teamRow}
              >
                <View style={[styles.hubIcon, { backgroundColor: theme.surface, borderColor: theme.border }]}>
                  <Ionicons name="log-in-outline" size={20} color={theme.accent} />
                </View>
                <Text variant="callout" style={{ color: theme.accent, flex: 1 }}>
                  {t('login.entry')}
                </Text>
              </PressableScale>
            )}

            <View style={[styles.sectionDivider, { backgroundColor: theme.border }]} />

            {ordered.map((team) => {
              return (
                <PressableScale
                  key={team.id}
                  onPress={() => onPickTeam(team)}
                  // Hub machines come from the account — they leave with it,
                  // not by long-press; only QR-scanned customs are removable here.
                  onLongPress={team.kind === 'hub' ? undefined : () => setConfirmTeam(team)}
                  haptic
                  scaleTo={0.97}
                  style={styles.teamRow}
                >
                  <TeamAvatar id={team.id} title={team.title} size={40} bordered />
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text variant="callout" numberOfLines={1}>
                      {team.title}
                    </Text>
                    <Text variant="caption" tone="faint" numberOfLines={1} ellipsizeMode="middle">
                      {team.serverUrl.replace(/^https?:\/\//, '')}
                    </Text>
                  </View>
                  {team.kind === 'hub' ? (
                    <StatusDot tone={team.online ? 'ok' : 'muted'} size={8} />
                  ) : null}
                </PressableScale>
              );
            })}
          </ScrollView>

          {/* Current account only — the small ⇄ button opens the global account
              switcher (WeChat-style) to switch / add / remove others. */}
          <View style={[styles.accounts, { borderTopColor: theme.border }]}>
            <View style={styles.accountRow}>
              <Ionicons
                name={session ? 'person-circle' : 'person-circle-outline'}
                size={18}
                color={session ? theme.accent : theme.textFaint}
              />
              <Text variant="caption" tone={session ? undefined : 'muted'} numberOfLines={1} style={{ flex: 1 }}>
                {session ? userEmail || t('login.entry') : t('login.entry')}
              </Text>
              <PressableScale
                onPress={() => {
                  if (session) setSwitcherOpen(true);
                  else {
                    onClose();
                    setTimeout(() => router.push('/login'), 80);
                  }
                }}
                haptic
                scaleTo={0.94}
                hitSlop={10}
                style={[styles.switchBtn, { borderColor: theme.border }]}
              >
                <Ionicons name="swap-horizontal" size={18} color={theme.accent} />
              </PressableScale>
            </View>
          </View>

          {/* 会议实录 is shelved — switch hidden on request (store kept, so
              restoring is just re-adding the row; the composer button stays
              gone because liveRecord defaults to off). */}

          {appVersion ? (
            <View style={[styles.footer, { borderTopColor: theme.border }]}>
              <Text variant="caption" tone="faint">
                {`v${appVersion}${buildNo ? ` (${buildNo})` : ''}${otaLabel ? ` · ${otaLabel}` : ''}`}
              </Text>
            </View>
          ) : null}
        </Animated.View>

        <ConfirmModal
          open={!!confirmTeam}
          title={t('teams.removeConfirmTitle')}
          body={confirmTeam ? t('teams.removeConfirmBody', { title: confirmTeam.title }) : undefined}
          confirmText={t('teams.remove')}
          cancelText={t('common.cancel')}
          destructive
          onConfirm={() => void onConfirmRemove()}
          onCancel={() => setConfirmTeam(null)}
        />


        <AccountSwitcher open={switcherOpen} onClose={() => setSwitcherOpen(false)} />
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  drawer: {
    position: 'absolute',
    top: 0,
    left: 0,
    bottom: 0,
    width: DRAWER_W,
    paddingHorizontal: spacing.md,
    borderRightWidth: StyleSheet.hairlineWidth,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    paddingHorizontal: spacing.sm,
    paddingTop: spacing.xs,
    paddingBottom: spacing.lg,
  },
  switchBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  scanBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  list: { paddingVertical: spacing.xs, gap: spacing.xs },
  accounts: {
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  accountRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.xs,
    paddingVertical: spacing.sm,
    borderRadius: radius.sm,
  },
  footer: {
    paddingHorizontal: spacing.sm,
    paddingTop: spacing.md,
    borderTopWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
  },
  teamRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
    borderRadius: radius.md,
  },
  hubIcon: {
    width: 40,
    height: 40,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sectionDivider: {
    height: StyleSheet.hairlineWidth,
    marginVertical: spacing.xs,
    marginHorizontal: spacing.md,
    opacity: 0.6,
  },
});
