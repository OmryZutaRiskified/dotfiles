#!/usr/bin/env bash
# Google Drive copy checks for home/bin/mac-backup.sh: a run whose copy or
# rename into the Drive folder fails must log FAIL, never OK. A false OK hides
# a missing off-machine backup from the log and from anything that reads it.
#
# Each case runs the script with the Mac's own /bin/bash, as its launchd agent
# does, against a scratch HOME, backup folder and stand-in Drive folder. The
# script still reads this Mac's app list and app preferences into the scratch
# backup folder, which is removed on exit. macOS only.
set -u
shopt -s nullglob

# shellcheck source=tests/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

if [ "$(uname -s)" != Darwin ]; then
  printf 'ok - skipped: mac-backup.sh runs only on macOS\n'
  exit 0
fi

SCRIPT="$ROOT/home/bin/mac-backup.sh"
# Not dotfiles_test_tmproot: through $(...) its cleanup runs in that subshell
# and nothing removes the root when this test exits.
TMP_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/mac-backup.XXXXXX")
# The cases lock folders; unlock them so the root can be removed.
trap 'chmod -R u+w "$TMP_ROOT"; rm -rf "$TMP_ROOT"' EXIT

# run_backup_case <name> <prepare-drive-function>
# Sets RC (script exit code), LOG_LINE (last backup.log line) and DRIVE.
run_backup_case() {
  local name=$1 prepare=$2 home backup
  home="$TMP_ROOT/$name/home"
  backup="$TMP_ROOT/$name/backup"
  DRIVE="$home/Library/CloudStorage/GoogleDrive-test/My Drive/Mac backup"
  mkdir -p "$home/.claude" "$DRIVE" "$backup"
  printf '# agent notes\n' > "$home/.claude/CLAUDE.md"
  printf '{"env":{"API_TOKEN":"not-a-real-token"}}\n' > "$home/.claude/settings.json"
  # A state file without last_ok_msg makes the script post its weekly
  # "backup OK" notification on this Mac's screen.
  printf 'fails=0\nlast_ok_msg=%s\nok_runs=0\n' "$(date +%s)" > "$backup/.state"
  "$prepare"
  HOME="$home" MAC_BACKUP_DIR="$backup" /bin/bash "$SCRIPT" >/dev/null 2>&1
  RC=$?
  LOG_LINE=$(tail -1 "$backup/backup.log")
}

drive_accepts_copy() { :; }

drive_refuses_new_files() { chmod 555 "$DRIVE"; }

# The script names the zip by its own date; block today's and tomorrow's name
# so a run that crosses midnight still meets a blocked rename target.
drive_blocks_rename() {
  local day
  # /bin/date: -v is the BSD form; a GNU date earlier on PATH rejects it.
  for day in "$(/bin/date +%F)" "$(/bin/date -v+1d +%F)"; do
    mkdir "$DRIVE/mac-backup-$day.zip"
    chmod 555 "$DRIVE/mac-backup-$day.zip"
  done
}

test_copy_works_logs_ok() {
  local zips
  run_backup_case ok drive_accepts_copy
  [ "$RC" -eq 0 ] || fail "a run with a working Drive copy exited $RC, expected 0"
  case "$LOG_LINE" in
    *" OK") : ;;
    *) fail "a run with a working Drive copy logged '$LOG_LINE', expected OK" ;;
  esac
  zips=("$DRIVE"/mac-backup-*.zip)
  [ "${#zips[@]}" -eq 1 ] && [ -s "${zips[0]}" ] || fail "a run with a working Drive copy left no zip in the Drive folder"
  pass "a working Drive copy logs OK and leaves the dated zip in the Drive folder"
}

test_failed_copy_logs_fail() {
  run_backup_case copy-refused drive_refuses_new_files
  [ "$RC" -eq 1 ] || fail "a run whose Drive copy failed exited $RC, expected 1"
  assert_contains "$LOG_LINE" " FAIL #1: cp: " "a run whose Drive copy failed logged '$LOG_LINE', expected FAIL with the copy error"
  assert_contains "$LOG_LINE" "Permission denied" "a run whose Drive copy failed did not log the copy error: '$LOG_LINE'"
  pass "a failed copy into the Drive folder logs FAIL with the copy error"
}

test_failed_rename_logs_fail() {
  run_backup_case rename-blocked drive_blocks_rename
  [ "$RC" -eq 1 ] || fail "a run whose Drive rename failed exited $RC, expected 1"
  assert_contains "$LOG_LINE" " FAIL #1: mv: " "a run whose Drive rename failed logged '$LOG_LINE', expected FAIL with the rename error"
  pass "a failed rename inside the Drive folder logs FAIL with the rename error"
}

test_copy_works_logs_ok
test_failed_copy_logs_fail
test_failed_rename_logs_fail
