// Copyright 2026 CiCy AI
// SPDX-License-Identifier: Apache-2.0

import { create } from 'zustand';

import { storage } from '@/src/store/storage';

// "Recently used" for the agent lists: when the user last OPENED each agent's
// chat on this device, per team (machine). Purely local — it is about what
// this person reaches for, not about which agent was busy last — and it also
// remembers whether the lists are sorted by it.
const KEY = 'cicy_recent_agents_v1';
// Enough for any roster; the oldest entries of a team fall off past this.
const MAX_PER_TEAM = 300;

type RecentState = {
  /** teamId → agent id (wid) → last-opened epoch ms */
  byTeam: Record<string, Record<string, number>>;
  /** Sort the agent lists by most recently used. */
  sortRecent: boolean;
  touch: (teamId: string | null | undefined, agentId: string) => void;
  setSortRecent: (on: boolean) => void;
};

function persist(s: Pick<RecentState, 'byTeam' | 'sortRecent'>): void {
  void storage.setItem(KEY, JSON.stringify({ byTeam: s.byTeam, sortRecent: s.sortRecent })).catch(() => {});
}

export const useRecentStore = create<RecentState>((set, get) => ({
  byTeam: {},
  sortRecent: false,
  touch: (teamId, agentId) => {
    const id = String(agentId || '').split(':')[0];
    if (!teamId || !id) return;
    let team = { ...(get().byTeam[teamId] ?? {}), [id]: Date.now() };
    const ids = Object.keys(team);
    if (ids.length > MAX_PER_TEAM) {
      team = Object.fromEntries(ids.map((k) => [k, team[k]] as const).sort((a, b) => b[1] - a[1]).slice(0, MAX_PER_TEAM));
    }
    const byTeam = { ...get().byTeam, [teamId]: team };
    set({ byTeam });
    persist({ byTeam, sortRecent: get().sortRecent });
  },
  setSortRecent: (on) => {
    set({ sortRecent: on });
    persist({ byTeam: get().byTeam, sortRecent: on });
  },
}));

// Self-hydrate on import (same pattern as the settings store). Until it lands
// the lists are simply in their default order.
void storage
  .getItem(KEY)
  .then((raw) => {
    if (!raw) return;
    try {
      const j = JSON.parse(raw);
      const byTeam: RecentState['byTeam'] = {};
      for (const [team, map] of Object.entries(j?.byTeam ?? {})) {
        if (!map || typeof map !== 'object') continue;
        const clean: Record<string, number> = {};
        for (const [id, ts] of Object.entries(map as Record<string, unknown>)) {
          if (typeof ts === 'number' && Number.isFinite(ts)) clean[id] = ts;
        }
        byTeam[team] = clean;
      }
      // Anything opened before hydration finished wins over the stored value.
      const live = useRecentStore.getState().byTeam;
      for (const [team, map] of Object.entries(live)) byTeam[team] = { ...(byTeam[team] ?? {}), ...map };
      useRecentStore.setState({ byTeam, sortRecent: j?.sortRecent === true });
    } catch {
      /* corrupt blob — keep defaults */
    }
  })
  .catch(() => {});

/** Stable sort, most recently used first; never-opened items keep their order after them. */
export function sortByRecent<T>(items: T[], recent: Record<string, number> | null | undefined, idOf: (item: T) => string): T[] {
  if (!recent) return items;
  return items
    .map((item, i) => ({ item, i, ts: recent[idOf(item)] ?? 0 }))
    .sort((a, b) => b.ts - a.ts || a.i - b.i)
    .map((x) => x.item);
}
