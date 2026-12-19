// Copyright 2026 CiCy AI
// SPDX-License-Identifier: Apache-2.0

// Design tokens — single source of truth for the entire app.
// Tone: warm, restrained, refined. Inspired by Claude mobile.

// Control-room palette: cool neutral paper and ink so that COLOUR is reserved
// for state — ember for the one action / selection on a screen, amber for an
// agent that is working right now, green for done/online, red for failure.
// (The earlier cream + clay wash tinted every surface and left state colours
// nothing to stand out against.)
const palette = {
  paper: '#F3F4F6',
  white: '#FFFFFF',
  mist: '#ECEEF1',
  hairline: '#E3E5E9',
  hairlineStrong: '#CDD1D8',

  ink900: '#0F1115',
  ink600: '#555B66',
  ink500: '#8A909B',

  accent500: '#E8521E',
  accent600: '#CC4416',
  accent200: '#F9C9B6',
  accent50: '#FDEEE8',

  ok500: '#12996A',
  warn500: '#E89A00',
  danger500: '#D5392B',

  black: '#000',
  transparent: 'transparent',
};

type Theme = {
  bg: string;            // page background
  surface: string;       // raised card / composer pill
  surfaceMuted: string;  // user bubble, very subtle row hover
  border: string;        // separators
  borderStrong: string;  // input borders
  text: string;          // primary text
  textMuted: string;     // secondary
  textFaint: string;     // tertiary / placeholder
  accent: string;        // primary action
  accentText: string;    // text on accent
  ok: string;
  warn: string;
  danger: string;
};

export const lightTheme: Theme = {
  bg: palette.paper,
  surface: palette.white,
  surfaceMuted: palette.mist,
  border: palette.hairline,
  borderStrong: palette.hairlineStrong,
  text: palette.ink900,
  textMuted: palette.ink600,
  textFaint: palette.ink500,
  accent: palette.accent500,
  accentText: palette.white,
  ok: palette.ok500,
  warn: palette.warn500,
  danger: palette.danger500,
};

export const darkTheme: Theme = {
  bg: '#0C0D0F',
  surface: '#16181C',
  surfaceMuted: '#1F2227',
  border: '#272A30',
  borderStrong: '#3A3E46',
  text: '#F2F3F5',
  textMuted: '#A4A9B3',
  textFaint: '#6F7580',
  accent: '#FF6A36',
  accentText: palette.white,
  ok: '#2CC08A',
  warn: '#FFB629',
  danger: '#F0604F',
};

export const spacing = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
  '2xl': 32,
  '3xl': 48,
} as const;

export const radius = {
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
  pill: 999,
} as const;

export const type = {
  // Match iOS / Android system font; refined hierarchy.
  display: { fontSize: 30, lineHeight: 36, fontWeight: '700' as const, letterSpacing: -0.5 },
  title: { fontSize: 22, lineHeight: 28, fontWeight: '700' as const, letterSpacing: -0.3 },
  h3: { fontSize: 17, lineHeight: 24, fontWeight: '600' as const, letterSpacing: -0.1 },
  body: { fontSize: 16, lineHeight: 24, fontWeight: '400' as const },
  bodyMedium: { fontSize: 16, lineHeight: 24, fontWeight: '500' as const },
  callout: { fontSize: 15, lineHeight: 22, fontWeight: '400' as const },
  caption: { fontSize: 13, lineHeight: 18, fontWeight: '400' as const },
  mono: { fontSize: 13, lineHeight: 18, fontWeight: '400' as const, fontFamily: 'Menlo' },
} as const;

export type ThemeShape = Theme;
export const palettes = palette;
