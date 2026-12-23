{ user, ... }:

{
  # Determinate already manages the Nix daemon, so nix-darwin shouldn't.
  nix.enable = false;

  nixpkgs.config.allowUnfree = true;
  nixpkgs.hostPlatform = "aarch64-darwin"; # use x86_64-darwin for Intel CPU

  system.primaryUser = user;
  users.users.${user} = {
    home = "/Users/${user}";
  };
  system.stateVersion = 6;
  security.pam.services.sudo_local.touchIdAuth = true;  # Touch ID for sudo
  system.defaults = {
    NSGlobalDomain = {
      AppleInterfaceStyle = "Dark";
      KeyRepeat = 2;          # fast key repeat
      InitialKeyRepeat = 15;  # short delay before repeat
      AppleShowAllExtensions = true;
    };
    dock.autohide = true;
    # Only the apps I actually launch from the Dock; all the Apple defaults are unpinned.
    dock.persistent-apps = [
      "/Applications/Google Chrome.app"
      "/Applications/Slack.app"
      "/Applications/zoom.us.app"
    ];
    # Join the iPhone hotspot by itself when no known Wi-Fi is in range (System Settings > Wi-Fi >
    # Ask to join hotspots). 0 = Never, 1 = Ask to join, 2 = Automatic, the order of that menu.
    # Needs the iPhone on the same Apple Account with Bluetooth and Wi-Fi on. The plist is root-owned
    # and Apple offers no public API for it: CoreWLAN's setter does nothing for an unentitled caller.
    CustomSystemPreferences."/Library/Preferences/SystemConfiguration/com.apple.airport.preferences" = {
      AutoHotspotMode = 2;
    };
    finder.FXPreferredViewStyle = "Nlsv";  # list view by default
    finder.CreateDesktop = false;          # clean desktop
    trackpad.Clicking = true;              # tap to click
    # MeetingBar: Control-Option-Command-J joins the Zoom meeting in progress, else the next one today.
    # Meetings come from the macOS Calendar app, which holds the work account (System Settings >
    # Internet Accounts): a work Google account can block MeetingBar's own Google sign-in.
    # Ticking calendars stays manual (MeetingBar > Preferences > Calendars): the picks are this Mac's
    # calendar IDs, and MeetingBar never ticks a newly added calendar by itself.
    CustomUserPreferences."leits.MeetingBar" = {
      # carbonKeyCode 38 = J; carbonModifiers 6400 = Control 4096 + Option 2048 + Command 256.
      KeyboardShortcuts_joinEventShortcut = ''{"carbonKeyCode":38,"carbonModifiers":6400}'';
      # MeetingBar keeps these choices as JSON strings, so the quotes are part of each value:
      # a bare string fails to decode and MeetingBar silently uses its own default instead.
      eventStoreProvider = ''"MacOS Calendar App"'';
      nonAllDayEvents = ''"show_inactive_without_meeting_link"'';  # listed greyed out and skipped by the join key: a focus block with no link never wins
      ongoingEventVisibility = ''"showTenMinBeforeNext"'';
      showEventsForPeriod = ''"today"'';
      personalEventsAppereance = ''"show_active"'';  # the app's own spelling; keeps a Zoom event with no guests
      joinEventNotification = false;                # no start-of-meeting pop-ups
    };
  };
  nix-homebrew = {
    enable = true;
    inherit user;
    autoMigrate = true;  # adopt the pre-existing /opt/homebrew install instead of erroring
  };
  # Launch these apps at login (Twingate/Border0 are IT-installed; Rectangle is installed outside Homebrew, see casks).
  # `open -a` is a no-op if already running.
  launchd.user.agents = builtins.listToAttrs (map (app: {
    name = "autostart-${app}";
    value.serviceConfig = {
      ProgramArguments = [ "/usr/bin/open" "-a" "/Applications/${app}.app" ];
      RunAtLoad = true;
      AbandonProcessGroup = true;
    };
  }) [ "Twingate" "Border0" "Stats" "Thaw" "MeetingBar" "macshot" "Rectangle" "Maccy" "Hammerspoon" ]);
  homebrew = {
    enable = true;
    onActivation.cleanup = "none";  # work Mac: never remove packages that aren't listed here (see VISION.md)
    onActivation.autoUpdate = true;
    onActivation.extraFlags = [ "--force" ];
    brews = [
      "herdr"
      "media-control"  # pause/resume media (home/bin/handy-pause-media.sh); not in nixpkgs
    ];
    # Claude Code is installed natively (~/.local/bin), not via cask.
    # IT-managed apps (Falcon, Okta Verify, Twingate, Slack, Chrome, Zoom, ...) are deliberately not listed.
    casks = [
      "wezterm"
      "stats"     # CPU / memory / disk in the menu bar
      "macshot"   # screenshots: OCR, scroll capture, annotation (open source)
      "handy"     # offline speech-to-text (open source)
      # Maccy (clipboard history) stays as the existing root-owned /Applications/Maccy.app:
      # the cask cannot replace it, so listing it here fails every rebuild. Fresh Mac: re-add "maccy".
      # Rectangle (window snapping) is the same case: /Applications/Rectangle.app is root-owned and not
      # a Homebrew install, so it is not listed; it still launches at login via launchd above.
      "thaw"      # menu bar manager: hide icons, show ones behind the notch (Ice fork)
      "meetingbar"  # menu bar calendar; its global key joins the current or next Zoom meeting
      "whatsapp"  # official native client (self-updates)
      "cursor-cli"  # Cursor agent CLI (`cursor-agent`)
      "google-drive"  # Drive for desktop: the daily mac-backup zip lands in My Drive/Mac backup
      "folx"      # download manager with torrent client (free; Pro is an in-app upgrade, not bought)
      "hammerspoon"  # global keys from home/.hammerspoon (Ctrl+F typo fix); not in nixpkgs. Needs Accessibility once.
      # OrbStack is installed manually from orbstack.dev (self-updates; the cask fails on this machine).
    ];
  };
}
