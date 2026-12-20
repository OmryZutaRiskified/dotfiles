#!/usr/bin/env bash
# home/bin/handy-pause-media.sh must pause media that is playing when a Handy
# recording starts and resume it when the recording ends, and must never start
# media that was not playing. Log lines are copied from Handy 0.10.1's own log.
set -u

# shellcheck source=tests/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

TMP_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/handy-pause-media.XXXXXX")
WATCHER=
trap '[ -n "$WATCHER" ] && kill "$WATCHER" $(pgrep -P "$WATCHER") 2>/dev/null; rm -rf "$TMP_ROOT"' EXIT

LOG="$TMP_ROOT/handy.log"
CALLS="$TMP_ROOT/calls"
STATE="$TMP_ROOT/playing"
: > "$LOG"; : > "$CALLS"
# Stand-in media-control: "get" answers from $STATE, every command is recorded.
cat > "$TMP_ROOT/media-control" <<STUB
#!/bin/bash
echo "\$1" >> "$CALLS"
[ "\$1" = get ] && printf '{"title":"x","playing":%s}\n' "\$(cat "$STATE")"
exit 0
STUB
chmod +x "$TMP_ROOT/media-control"

START='[2026-12-20][10:31:04][handy_app_lib::shortcut::handy_keys][DEBUG] Registered handy-keys shortcut: cancel -> Hotkey { modifiers: Modifiers(0x0), key: Some(Escape) }'
STOP='[2026-12-20][10:31:06][handy_app_lib::shortcut::handy_keys][DEBUG] Unregistered handy-keys shortcut: cancel'

HANDY_LOG="$LOG" MEDIA_CONTROL="$TMP_ROOT/media-control" /bin/bash "$ROOT/home/bin/handy-pause-media.sh" &
WATCHER=$!
sleep 1  # let tail open the log before lines are appended

# emit <line>: append a log line and wait for the watcher to act on it.
emit() { echo "$1" >> "$LOG"; sleep 1.5; }

echo true > "$STATE"
emit "$START"; emit "$STOP"
calls=$(paste -sd' ' "$CALLS")
[ "$calls" = "get pause play" ] || fail "playing media: expected 'get pause play', got '$calls'"
pass "pauses playing media for a recording and resumes it after"

: > "$CALLS"; echo false > "$STATE"
emit "$START"; emit "$STOP"
calls=$(paste -sd' ' "$CALLS")
[ "$calls" = "get" ] || fail "nothing playing: expected only 'get', got '$calls'"
pass "leaves media alone when nothing was playing"
