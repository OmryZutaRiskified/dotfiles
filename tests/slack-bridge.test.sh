#!/usr/bin/env bash
# Runs tests/slack-bridge.test.ts with Node's built-in runner (Node 24+, which
# strips TypeScript types itself). Skipped where Node is too old or missing.
set -u
# shellcheck source=tests/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

command -v node >/dev/null 2>&1 || { printf 'ok - skipped: node not installed\n'; exit 0; }
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 24 ] || { printf 'ok - skipped: needs Node 24+\n'; exit 0; }
node --test "$ROOT/tests/slack-bridge.test.ts" || fail "slack-bridge tests"
pass "slack-bridge tests"
