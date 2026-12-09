#!/usr/bin/env bash
# The repo's Claude settings are deep-merged into ~/.claude/settings.json (see
# home.nix). This repo is public, so the work-specific trust rules (autoMode)
# must stay in the local file only: they name the employer's org and internal
# services.
set -u

# shellcheck source=tests/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

command -v jq >/dev/null 2>&1 || fail "jq is needed to read the repo's Claude settings"

SETTINGS="$ROOT/home/.claude/settings.json"
jq -e . "$SETTINGS" >/dev/null 2>&1 || fail "$SETTINGS is not valid JSON"

jq -e 'has("autoMode") | not' "$SETTINGS" >/dev/null \
  || fail "home/.claude/settings.json sets autoMode: keep it only in the local ~/.claude/settings.json, this repo is public"
pass "the repo's Claude settings carry no autoMode"
