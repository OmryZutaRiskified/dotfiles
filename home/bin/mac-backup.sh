#!/bin/bash
# Daily snapshot of the hard-to-rebuild parts of this Mac into ~/Backups/mac-backup,
# then a dated zip of it (minus transcripts and repo bundles) to Google Drive.
# Run by the launchd agent declared in home.nix. Layout and restore steps: the
# folder's README.md. Never copies secrets (SSH private key, gh hosts.yml,
# ~/.zshrc.local values, tokens in ~/.claude/settings.json).
#
# Notifications: one "all OK" message a week, and one alert when 3 runs in a
# row have failed (repeated every 3 further failures).
set -uo pipefail
export PATH="/etc/profiles/per-user/$USER/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
shopt -s nullglob

B="${MAC_BACKUP_DIR:-$HOME/Backups/mac-backup}"
STATE="$B/.state"
LOG="$B/backup.log"
mkdir -p "$B"

notify() { /usr/bin/osascript -e "display notification \"$2\" with title \"$1\"" >/dev/null 2>&1 || true; }
state_get() { [ -f "$STATE" ] && sed -n "s/^$1=//p" "$STATE" | tail -1; }
now=$(date +%s)
today=$(date +%F)

run_backup() {
  set -e
  mkdir -p "$B"/{apps,configs/app-prefs,configs/claude,claude/memory,claude/sessions-private,browser,ssh,photos,repos}

  # apps
  {
    echo "# Installed apps - $today"
    echo; echo "## /Applications"; ls /Applications | sed 's/^/- /'
    echo; echo "## Homebrew casks"; brew list --cask 2>/dev/null | sed 's/^/- /' || true
    echo; echo "## Homebrew formulae"; brew list --formula 2>/dev/null | sed 's/^/- /' || true
    echo; echo "## Nix (home-manager) binaries"; ls "/etc/profiles/per-user/$USER/bin" 2>/dev/null | sed 's/^/- /' || true
    echo; echo "## Launch agents"; ls "$HOME/Library/LaunchAgents" 2>/dev/null | sed 's/^/- /' || true
  } > "$B/apps/installed-apps.md"
  sw_vers > "$B/apps/macos-version.txt"

  # configs: Claude instructions, redacted settings, app preferences
  cp -L "$HOME/.claude/CLAUDE.md" "$B/configs/claude/CLAUDE.md"
  jq 'walk(if type == "object" then with_entries(
        if (.key | test("token|secret|key|auth|header|password"; "i")) and (.value | type) == "string"
        then .value = "<redacted>" else . end) else . end)' \
    "$HOME/.claude/settings.json" > "$B/configs/claude/settings.redacted.json"
  for id in eu.exelban.Stats com.stonerl.Thaw org.p0deje.Maccy; do
    defaults export "$id" "$B/configs/app-prefs/$id.plist" 2>/dev/null || true
  done

  # claude: memory and session transcripts (transcripts stay local, never upload)
  for m in "$HOME"/.claude/projects/*/memory; do
    mkdir -p "$B/claude/memory/$(basename "$(dirname "$m")")"
    cp -R "$m/." "$B/claude/memory/$(basename "$(dirname "$m")")/"
  done
  for f in "$HOME"/.claude/projects/*/*.jsonl "$HOME/.claude/history.jsonl"; do
    [ -f "$f" ] && cp -p "$f" "$B/claude/sessions-private/"
  done

  # browser bookmarks
  for p in "$HOME/Library/Application Support/Google/Chrome"/*/Bookmarks; do
    cp "$p" "$B/browser/chrome-$(basename "$(dirname "$p")")-bookmarks.json"
  done

  # ssh: public keys only
  for k in "$HOME"/.ssh/*.pub; do cp "$k" "$B/ssh/"; done

  # repos: remotes, unpushed state, and a full bundle of each repo under ~/dev
  {
    echo "# Git repos - $today"
    for g in "$HOME"/dev/*/.git "$HOME"/dev/*/*/.git; do
      d=$(dirname "$g"); name=$(basename "$d")
      echo; echo "## $d"
      # strip any user:token@ from remote URLs: repos.md is uploaded to Drive
      git -C "$d" remote -v | sed -E -e 's#(://)[^/@]*@#\1#' -e 's/^/    /'
      echo "    branch: $(git -C "$d" status -sb | head -1)"
      echo "    uncommitted files: $(git -C "$d" status --short | wc -l | tr -d ' ')"
      git -C "$d" bundle create "$B/repos/$name.bundle.tmp" --all >/dev/null 2>&1 \
        && mv "$B/repos/$name.bundle.tmp" "$B/repos/$name.bundle"
    done
  } > "$B/repos/repos.md"

  # guard: the snapshot must never contain a private key or the gh credentials file
  rm -f "$B/configs/dot-config/gh/hosts.yml"
  if grep -rIl "BEGIN OPENSSH PRIVATE KEY" "$B" --exclude-dir=sessions-private >/dev/null 2>&1; then
    echo "private key found in snapshot" >&2; return 1
  fi

  upload_to_drive
}

# Off-machine copy: one dated zip a day into the "Mac backup" folder of My Drive,
# through the Google Drive for desktop app (rclone is blocked by the Workspace
# admin). Session transcripts and repo bundles stay local: transcripts can hold
# work data, and bundles are large and already recoverable from remotes.
DRIVE_KEEP_DAYS=30
upload_to_drive() {
  local dest tmp zip
  dest=$(ls -d "$HOME"/Library/CloudStorage/GoogleDrive-*/"My Drive"/"${MAC_BACKUP_DRIVE_FOLDER:-Mac backup}" 2>/dev/null | head -1)
  [ -n "$dest" ] || {
    echo "drive upload: Google Drive for desktop is not signed in, or My Drive has no '${MAC_BACKUP_DRIVE_FOLDER:-Mac backup}' folder" >&2
    return 1
  }
  tmp=$(mktemp -d) || return 1
  # run_backup runs in a subshell under set -e: clean the zip up on any exit, including a failed upload
  # Expand $tmp now: the EXIT trap fires after this function's locals are gone (set -u).
  trap "rm -rf '$tmp'" EXIT
  zip="$tmp/mac-backup-$today.zip"
  ( cd "$B" && /usr/bin/zip -qr "$zip" . \
      -x 'claude/sessions-private/*' -x 'repos/*.bundle' -x 'repos/*.bundle.tmp' -x '.state' -x '*.DS_Store' \
      -x '*.sock' -x '*.sock.*' )  # zip follows symlinked config dirs; live sockets (herdr) cannot be zipped
  # Not `cp && mv`: set -e ignores a failure left of &&, so a failed copy would log OK.
  cp "$zip" "$dest/mac-backup-$today.zip.part" || return 1
  mv "$dest/mac-backup-$today.zip.part" "$dest/mac-backup-$today.zip" || return 1
  # Prune old daily zips this job wrote; never touches anything else in the folder.
  # Best effort: launchd's bash may not be allowed to list the Drive folder (macOS privacy),
  # and a failed prune must not fail the backup that was just uploaded.
  find "$dest" -maxdepth 1 -name 'mac-backup-*.zip' -mtime +"$DRIVE_KEEP_DAYS" -delete 2>/dev/null \
    || echo "drive prune skipped: cannot list $dest" >&2
}

fails=$(state_get fails); fails=${fails:-0}
last_ok_msg=$(state_get last_ok_msg); last_ok_msg=${last_ok_msg:-0}
ok_runs=$(state_get ok_runs); ok_runs=${ok_runs:-0}

# Not inside `if`: bash ignores `set -e` in a condition, which would hide failures.
out=$( (run_backup) 2>&1 )
rc=$?
if [ "$rc" -eq 0 ]; then
  fails=0; ok_runs=$((ok_runs + 1))
  echo "$(date '+%F %T') OK" >> "$LOG"
  if [ $((now - last_ok_msg)) -ge $((7 * 86400)) ]; then
    notify "Mac backup OK" "$ok_runs successful runs since the last report. Latest: $today."
    last_ok_msg=$now; ok_runs=0
  fi
  status=0
else
  fails=$((fails + 1))
  echo "$(date '+%F %T') FAIL #$fails: $(echo "$out" | tail -3 | tr '\n' ' ')" >> "$LOG"
  if [ $((fails % 3)) -eq 0 ]; then
    notify "Mac backup is failing" "$fails runs in a row failed. See ~/Backups/mac-backup/backup.log"
  fi
  status=1
fi

printf 'fails=%s\nlast_ok_msg=%s\nok_runs=%s\nlast_run=%s\n' "$fails" "$last_ok_msg" "$ok_runs" "$today" > "$STATE"
tail -n 200 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"
exit $status
