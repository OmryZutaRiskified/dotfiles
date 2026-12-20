#!/usr/bin/env bash
# Typo-fix keys (home/.hammerspoon/typo_fix_core.lua): the text logic behind
# Ctrl+F (fix the word at the cursor) and Ctrl+Shift+F (fix the whole line),
# fed with real harper-cli output and the repo's word list, as the key does.
# Hammerspoon's keystrokes and pasteboard are checked live, not here.
set -u

# shellcheck source=tests/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

command -v nix >/dev/null 2>&1 || fail "nix is needed to build harper and Lua from the flake's nixpkgs"

# The flake's own pins, so the test runs the harper the rebuild installs (home.nix).
FLAKE="(builtins.getFlake \"$ROOT\").inputs"
PKGS="$FLAKE.nixpkgs.legacyPackages.\${builtins.currentSystem}"
HARPER=$(nix build --no-link --print-out-paths --impure --expr "$FLAKE.nixpkgs-unstable.legacyPackages.\${builtins.currentSystem}.harper")/bin/harper-cli \
  || fail "could not build harper from the flake's nixpkgs"
LUA=$(nix build --no-link --print-out-paths --impure --expr "$PKGS.lua5_4.withPackages (l: [ l.dkjson ])")/bin/lua \
  || fail "could not build Lua 5.4 (Hammerspoon's version) with dkjson"

# fixed <word|line> <text> [taught pairs]: what the key would paste back for
# text, with the taught pairs as replacements.txt would hold them.
fixed() {
  local mode=$1 text=$2 taught=${3:-} json
  json=$(printf '%s' "$text" | "$HARPER" lint --format json --quiet -u "$ROOT/home/.config/harper/dictionary.txt" 2>/dev/null)
  [ -n "$json" ] || json='[]'
  HARPER_JSON=$json MODE=$mode TEXT=$text TAUGHT=$taught "$LUA" -e "
    package.path = '$ROOT/home/.hammerspoon/?.lua;' .. package.path
    local core = require('typo_fix_core')
    local lints = require('dkjson').decode(os.getenv('HARPER_JSON'))
    local taught = core.parseReplacements(os.getenv('TAUGHT'))
    io.write((core.fix(os.getenv('TEXT'), lints, os.getenv('MODE'), taught)))"
}

check() {
  local mode=$1 text=$2 want=$3 message=$4 taught=${5:-} got
  got=$(fixed "$mode" "$text" "$taught")
  [ "$got" = "$want" ] || fail "$message: '$text' became '$got', expected '$want'"
  pass "$message"
}

# The captain's own example from the Slack screenshot.
check word "segment for test emrchant?" "segment for test merchant?" \
  "Ctrl+F fixes the word before the cursor, past trailing punctuation"
check word "adress for test emrchant" "adress for test merchant" \
  "Ctrl+F touches only the word at the cursor, not earlier typos"
check word "segment for test merchant" "segment for test merchant" \
  "Ctrl+F changes nothing when the word at the cursor is spelled right"
check line "Their is a adress for test emrchant" "There is an address for test merchant" \
  "Ctrl+Shift+F fixes every typo and grammar slip on the line"
# Harper flags lowercase sentence starts only in multi-sentence lines like this one.
check line "the job is done. next we fix the emrchant" "the job is done. next we fix the merchant" \
  "Ctrl+Shift+F leaves a lowercase chat line lowercase"
check line "run kubectl and argocd and k9s on databricks" "run kubectl and argocd and k9s on databricks" \
  "work words in the dotfiles word list are left alone"
check line "שלום emrchant" "שלום merchant" \
  "Hebrew words are left alone and positions after them stay right"
check word "kubectl" "kubectl" \
  "Ctrl+F leaves a word-list word at the cursor alone"

# Taught pairs (Ctrl+Option+F writes them to replacements.txt). Harper's own
# first suggestion for "emrchant" is "merchant", so "merchants" can only come
# from the taught pair.
TAUGHT=$(printf '%s\n' "emrchant -> merchants" "teh -> the" "# teh -> tea")
check word "segment for test emrchant?" "segment for test merchants?" \
  "Ctrl+F applies a taught pair before Harper's suggestion" "$TAUGHT"
check line "Teh adress for emrchant" "The address for merchants" \
  "Ctrl+Shift+F applies taught pairs, keeping a capital first letter, and Harper's fixes elsewhere" "$TAUGHT"
check word "fix teh" "fix the" \
  "a commented-out pair in replacements.txt teaches nothing" "$TAUGHT"
