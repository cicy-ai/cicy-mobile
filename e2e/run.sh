#!/usr/bin/env bash
# Browser end-to-end tests for the web build.
#
#   npm run test:e2e              build the web app, run every suite
#   E2E_DIST=<dir> npm run test:e2e   reuse an existing `expo export -p web`
#
# Each suite serves the export from a local static server, drives it in
# headless Chrome (puppeteer) and answers the hub / machine API itself, so no
# account, machine or network is needed. The microphone is Chrome's fake
# capture device.
#
# voice-real is opt-in — it plays a WAV of real speech into the recorder and
# sends the browser's actual upload to OpenAI:
#   E2E_SAY_WAV=<speech.wav> OPENAI_API_KEY=… npm run test:e2e
# (its assertion expects the phrase 「请帮我检查一下今天的发布日志，看看有没有报错。」)
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$PWD
if [ -z "${PUPPETEER_EXECUTABLE_PATH:-}" ]; then
  LOCAL=$(ls -d "$ROOT"/chrome/*/chrome-linux64/chrome 2>/dev/null | tail -1 || true)
  [ -n "$LOCAL" ] && export PUPPETEER_EXECUTABLE_PATH=$LOCAL
fi
DIST=${E2E_DIST:-}
OUT=$(mktemp -d)
trap 'rm -rf "$OUT"' EXIT
if [ -z "$DIST" ]; then
  DIST=$OUT/web
  echo "▸ building web export"
  npx expo export -p web --output-dir "$DIST" >/dev/null
fi
mkdir -p "$OUT/shots"
fail=0
run() {
  local name=$1; shift
  echo "▸ $name"
  if node "e2e/$name.test.mjs" "$ROOT" "$DIST" "$@" 2>&1 | grep -E '^(PASS|FAIL|[0-9]+ FAILED|ALL PASSED|Error|TRANSCRIPT|LIVE-DURING)' ; then :; fi
  [ "${PIPESTATUS[0]}" -eq 0 ] || fail=1
}
run nav "My machines"
run recent
run home x "$OUT/shots" e2e
run voice x "$OUT/shots" e2e
if [ -n "${E2E_SAY_WAV:-}" ] && [ -n "${OPENAI_API_KEY:-}" ]; then
  SAY_WAV=$E2E_SAY_WAV E2E_DIR=$OUT run voice-real x "$OUT/shots" e2e
else
  echo "▸ voice-real skipped (set E2E_SAY_WAV and OPENAI_API_KEY)"
fi
# voice-live: the same speech, streamed to a machine's live relay
# (E2E_LIVE_RELAY=ws://host:port of a cicy-code that serves /api/stt/live).
if [ -n "${E2E_SAY_WAV:-}" ] && [ -n "${E2E_LIVE_RELAY:-}" ]; then
  SAY_WAV=$E2E_SAY_WAV E2E_DIR=$OUT run voice-live x "$OUT/shots" e2e
else
  echo "▸ voice-live skipped (set E2E_SAY_WAV and E2E_LIVE_RELAY)"
fi
[ $fail -eq 0 ] && echo "E2E: ALL SUITES PASSED" || { echo "E2E: FAILURES"; exit 1; }
