// Copyright 2026 CiCy AI
// SPDX-License-Identifier: Apache-2.0

// One project of a hub machine: its agents. The same screen as /agents — it
// reads the `project` route param and lists that project only. A real route
// (rather than state inside /agents) so that every kind of "back" — Android
// button, iOS swipe, browser history, Telegram's header button — returns to
// the project list instead of skipping to the machine list.
export { default } from '../agents';
