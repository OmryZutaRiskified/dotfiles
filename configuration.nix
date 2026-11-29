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
    finder.FXPreferredViewStyle = "Nlsv";  # list view by default
    finder.CreateDesktop = false;          # clean desktop
    trackpad.Clicking = true;              # tap to click
  };
  nix-homebrew = {
    enable = true;
    inherit user;
    autoMigrate = true;  # adopt the pre-existing /opt/homebrew install instead of erroring
  };
  # Launch these apps at login (Twingate/Border0 are IT-installed). `open -a` is a no-op if already running.
  launchd.user.agents = builtins.listToAttrs (map (app: {
    name = "autostart-${app}";
    value.serviceConfig = {
      ProgramArguments = [ "/usr/bin/open" "-a" "/Applications/${app}.app" ];
      RunAtLoad = true;
      AbandonProcessGroup = true;
    };
  }) [ "Twingate" "Border0" "Stats" "Thaw" ]);
  homebrew = {
    enable = true;
    onActivation.cleanup = "none";  # work Mac: never remove packages that aren't listed here (see VISION.md)
    onActivation.autoUpdate = true;
    onActivation.extraFlags = [ "--force" ];
    brews = [
      "herdr"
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
      "thaw"      # menu bar manager: hide icons, show ones behind the notch (Ice fork)
      "whatsapp"  # official native client (self-updates)
      # OrbStack is installed manually from orbstack.dev (self-updates; the cask fails on this machine).
    ];
  };
}
