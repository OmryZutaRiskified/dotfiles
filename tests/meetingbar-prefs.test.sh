#!/usr/bin/env bash
# MeetingBar preference checks for configuration.nix
# (system.defaults.CustomUserPreferences."leits.MeetingBar").
#
# MeetingBar reads its choice settings through the Defaults library, which keeps
# a String-backed Codable enum as a JSON string: the stored value is
# "MacOS Calendar App" with the quotes. A pin without the quotes fails to
# decode, and MeetingBar silently uses its own default instead.
#
# Reads the pinned values from the evaluated flake, the same values the
# nix-darwin activation writes with `defaults write`.
set -u

# shellcheck source=tests/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

for tool in nix jq; do
  command -v "$tool" >/dev/null 2>&1 || fail "$tool is needed to read the evaluated MeetingBar pins"
done

PINS=$(nix eval --json "$ROOT#darwinConfigurations.mac.config.system.defaults.CustomUserPreferences" \
  | jq -c '."leits.MeetingBar"') || fail "could not evaluate the MeetingBar pins from the flake"

# decoded <key>: what MeetingBar reads for a JSON-string pin, or a fail.
decoded() {
  jq -er --arg k "$1" '.[$k] | fromjson | strings' <<<"$PINS" 2>/dev/null \
    || fail "MeetingBar cannot decode the '$1' pin $(jq -c --arg k "$1" '.[$k]' <<<"$PINS"): it needs the quotes inside the value, such as ''\"today\"'' in Nix"
}

# The work Google account blocks MeetingBar's own Google sign-in
# (Error 400: access_not_configured), so meetings must come from the macOS Calendar app.
test_calendar_source_is_macos_calendar() {
  local source
  source=$(decoded eventStoreProvider) || exit 1
  [ "$source" = "MacOS Calendar App" ] \
    || fail "MeetingBar's calendar source decodes to '$source', expected the macOS Calendar app ('MacOS Calendar App')"
  pass "MeetingBar reads its meetings from the macOS Calendar app"
}

# Each of these keys is a String-backed Codable enum in MeetingBar's DefaultsKeys.swift.
test_every_choice_pin_decodes() {
  local key
  for key in eventStoreProvider nonAllDayEvents ongoingEventVisibility showEventsForPeriod personalEventsAppereance; do
    decoded "$key" >/dev/null
  done
  pass "every MeetingBar choice pin is a JSON string MeetingBar can decode"
}

test_calendar_source_is_macos_calendar
test_every_choice_pin_decodes
