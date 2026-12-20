#!/usr/bin/env bash
# Live check of the typo-fix keys inside the running Hammerspoon app: checks
# its last config load logged no Lua error, then runs the same harper
# check the keys run (typo_fix.check: no keystrokes, windows or clipboard) and
# checks the result and that nothing logged an error. Run it on a Mac where
# Hammerspoon is running this repo's config, after the rebuild or a teammate
# install (README, "Typo-fix keys").
set -u

# shellcheck source=tests/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

HS=$(command -v hs || true)
[ -n "$HS" ] || fail "the hs command is missing: install Hammerspoon (brew install --cask hammerspoon)"

# hs can block past its own -t limit while Hammerspoon starts or reloads, and
# it outlives SIGALRM, so each call is killed outright after ten seconds.
hsc() {
  local out pid watchdog
  out=$(mktemp "${TMPDIR:-/tmp}/typo-fix-hs.XXXXXX")
  "$HS" -q -t 10 -c "$1" >"$out" 2>/dev/null &
  pid=$!
  ( sleep 10; kill -9 "$pid" ) >/dev/null 2>&1 &
  watchdog=$!
  wait "$pid" 2>/dev/null
  kill "$watchdog" 2>/dev/null
  tail -n 1 "$out"
  rm -f "$out"
}

# Right after Hammerspoon starts, its command port needs a few seconds.
for _ in $(seq 15); do [ "$(hsc 'return "up"')" = "up" ] && break; sleep 1; done
[ "$(hsc 'return "up"')" = "up" ] \
  || fail "Hammerspoon is not running with hs.ipc loaded (home/.hammerspoon/init.lua loads it)"

# Errors from the last config load onward: Hammerspoon's own load errors and
# hs.logger error lines both carry ERROR. Reload Hammerspoon first to check a
# fresh load.
# Matched inside Hammerspoon so the answer is one line (hsc keeps the last line).
errors_since() {
  hsc "local found = {}
    for line in hs.console.getConsole():sub($1):gmatch('[^\\n]+') do
      if line:find('ERROR', 1, true) or line:find('attempt to', 1, true) then found[#found + 1] = line end
    end
    return table.concat(found, ' | ')"
}

# Errors first: a raised load error, such as a missing typo_fix_core.lua, also
# leaves typo_fix unloaded, and the error line names the cause.
START=$(hsc 'local c = hs.console.getConsole(); local i = 1; for p in c:gmatch("()%-%- Loading [^\n]*init%.lua") do i = p end; return i')

found=$(errors_since "$START")
[ -z "$found" ] || fail "the config logged errors on load: $found"
pass "Hammerspoon loads the typo-fix config with no errors"

[ "$(hsc 'return tostring(package.loaded.typo_fix ~= nil)')" = "true" ] \
  || fail "Hammerspoon has not loaded the typo_fix module (home/.hammerspoon/init.lua)"

# check <word|line> <text> <expected>: the key's harper check, inside Hammerspoon.
check() {
  local mode=$1 text=$2 want=$3 got
  hsc "require('typo_fix').check([==[$text]==], '$mode'); return 'started'" >/dev/null
  for _ in $(seq 40); do
    [ "$(hsc 'return tostring(require("typo_fix").lastCheck.done)')" = "true" ] && break
    sleep 0.25
  done
  got=$(hsc 'local r = require("typo_fix").lastCheck; return r.err and ("error: " .. r.err) or r.fixed')
  [ "$got" = "$want" ] || fail "Hammerspoon's $mode check turned '$text' into '$got', expected '$want'"
  pass "Hammerspoon's $mode check turns '$text' into '$want'"
}

# The captain's own Slack examples.
check word "segment for test emrchant?" "segment for test merchant?"
check line "view thecomment" "view the comment"

# Teaching, into a scratch file so the real replacements.txt is untouched.
TAUGHT=$(mktemp "${TMPDIR:-/tmp}/typo-fix-taught.XXXXXX")
before=$(hsc 'return tostring(require("typo_fix").replacementsPath)')
if [ "$before" = "nil" ]; then restore=nil; else restore="[==[$before]==]"; fi
# Put the module's own path back however this test ends.
trap 'hsc "require(\"typo_fix\").replacementsPath = $restore; return \"reset\"" >/dev/null; rm -f "$TAUGHT"' EXIT
hsc "require('typo_fix').replacementsPath = [==[$TAUGHT]==]; return 'set'" >/dev/null
taught=$(hsc 'local failure = require("typo_fix").teach("emrchant", "merchants"); return tostring(failure)')
[ "$taught" = "nil" ] || fail "Hammerspoon could not save a taught pair: $taught"
# Harper alone gives "merchant", so "merchants" proves the taught pair won.
check word "segment for test emrchant?" "segment for test merchants?"
[ "$(cat "$TAUGHT")" = "emrchant -> merchants" ] || fail "the taught pair was saved as '$(cat "$TAUGHT")'"
pass "a pair taught in Hammerspoon is saved as 'emrchant -> merchants'"

found=$(errors_since "$START")
[ -z "$found" ] || fail "the checks logged errors: $found"
pass "the checks logged no errors"
