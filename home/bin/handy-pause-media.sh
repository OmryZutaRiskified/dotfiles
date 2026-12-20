#!/bin/bash
# Pauses whatever is playing (YouTube in a browser, Spotify, Music, ...) while
# Handy records, and resumes it when the recording ends. Handy has no such
# setting (only "Mute while recording", which keeps the media playing).
#
# Handy has no recording hook, so this follows its log: it registers its Escape
# cancel key exactly while a recording runs. Those are DEBUG lines, so Handy's
# log level must stay at debug (Settings > Debug). Media is resumed only if this
# script paused it, never started.
log=${HANDY_LOG:-$HOME/Library/Logs/com.pais.handy/handy.log}
mc=${MEDIA_CONTROL:-/opt/homebrew/bin/media-control}  # brew: MediaRemote needs its workaround on macOS 15.4+

paused=0
tail -n 0 -F "$log" 2>/dev/null | while IFS= read -r line; do
  case $line in
    *"Registered handy-keys shortcut: cancel"*)
      paused=0
      if "$mc" get | grep -q '"playing":true'; then "$mc" pause && paused=1; fi
      ;;
    *"Unregistered handy-keys shortcut: cancel"*)
      if [ "$paused" = 1 ]; then "$mc" play; fi
      paused=0
      ;;
  esac
done
