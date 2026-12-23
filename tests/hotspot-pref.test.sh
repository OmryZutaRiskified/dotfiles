#!/usr/bin/env bash
# The Mac must join the iPhone hotspot by itself when no known Wi-Fi is in range:
# System Settings > Wi-Fi > Ask to join hotspots = Automatic (the captain chose
# it over Ask to join). configuration.nix pins it as AutoHotspotMode in the
# root-owned airport preferences plist.
#
# Reads the evaluated nix-darwin activation script, the text that `darwin-rebuild
# switch` runs as root, and checks the `defaults write` it would issue.
set -u

# shellcheck source=tests/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

command -v nix >/dev/null 2>&1 || fail "nix is needed to read the evaluated activation script"

SCRIPT=$(nix eval --raw "$ROOT#darwinConfigurations.mac.config.system.activationScripts.defaults.text") \
  || fail "could not evaluate the system defaults activation script from the flake"

PLIST=/Library/Preferences/SystemConfiguration/com.apple.airport.preferences

# The plist value of the AutoHotspotMode write, or empty when none is issued.
written_mode() {
  awk -v plist="$PLIST" '
    index($0, "defaults write " plist " AutoHotspotMode ") == 1 { grab = 1; next }
    grab && /<integer>/ { gsub(/<[^>]*>/, ""); print; exit }
    grab && /<\/plist>/ { exit }
  ' <<<"$SCRIPT"
}

test_hotspot_mode_is_automatic() {
  local mode
  mode=$(written_mode)
  [ -n "$mode" ] || fail "no 'defaults write' of AutoHotspotMode into $PLIST in the activation script"
  # 0 = Never, 1 = Ask to join, 2 = Automatic, the order of the Wi-Fi settings menu.
  [ "$mode" = "2" ] || fail "AutoHotspotMode is pinned to $mode, expected 2 (Automatic)"
  pass "the Mac joins the iPhone hotspot automatically when no known Wi-Fi is in range"
}

test_hotspot_mode_is_automatic
