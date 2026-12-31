{ config, lib, pkgs, user, inputs, ... }:

let
  dotfiles = "${config.home.homeDirectory}/.dotfiles";
in

{
  home.username = user;
  home.homeDirectory = "/Users/${user}";
  home.stateVersion = "24.11";
  home.packages = with pkgs; [
    # cli i use constantly
    ripgrep   # fast search
    fd        # fast find
    fzf       # fuzzy finder
    jq        # json on the command line
    lazygit
    neovim
    ffmpeg    # video encoding for the story-video skill
    gemini-cli  # Google's Gemini CLI; takes a company Code Assist license or a paid API key, since personal plans moved to Antigravity CLI
    # offline spell and grammar checker (harper-cli) behind the Hammerspoon typo-fix keys;
    # from unstable, since 2.3.0 in the stable release splits "adress" into "a dress"
    inputs.nixpkgs-unstable.legacyPackages.${pkgs.stdenv.hostPlatform.system}.harper
    (callPackage ./packages/groundcover.nix { })  # groundcover CLI (not in nixpkgs or Homebrew)
    (callPackage ./packages/blender.nix { })  # Blender 3D, official macOS build (nixpkgs would compile it)
    # cloud / infra
    gh
    awscli2
    kubectl
    k9s
    argocd    # Argo CD CLI (nixpkgs 3.3.x, one minor from the 3.2.x staging server)
    databricks-cli  # Databricks CLI, for read-only SQL warehouse monitoring (sign in with databricks auth login)
    terraform
    # firstmate (~/dev/firstmate) crew toolchain
    tmux
    inputs.treehouse.packages.${pkgs.stdenv.hostPlatform.system}.treehouse
    inputs.no-mistakes.packages.${pkgs.stdenv.hostPlatform.system}.no-mistakes
    # the font everything renders in
    nerd-fonts.hack
  ];
  fonts.fontconfig.enable = true;
  home.sessionVariables.EDITOR = "nvim";
  home.sessionPath = [ "$HOME/.local/bin" ];  # native Claude Code

  # Per-project language versions (replaces nvm / pyenv).
  programs.mise = {
    enable = true;
    enableZshIntegration = true;
    globalConfig.tools = {
      node = "lts";
      python = "3.13";
    };
  };

  programs.git = {
    enable = true;
    settings.user = {
      name = "Omry Zuta";
      email = "omry.zuta@riskified.com";
    };
    # HTTPS GitHub remotes authenticate through the gh login (no SSH key needed).
    settings.credential."https://github.com".helper = [ "" "!gh auth git-credential" ];
  };

  programs.zsh = {
    enable = true;
    autosuggestion.enable = true;      # ghost text from history
    syntaxHighlighting.enable = true;  # commands turn green when valid
    initContent = ''
      bindkey '^f' autosuggest-accept
      # Secrets and machine-local tweaks live here, never in this repo.
      [ -f "$HOME/.zshrc.local" ] && source "$HOME/.zshrc.local"
    '';
    shellAliases = {
      ".." = "cd ..";
      add = "git add .";
      push = "git push";
      pull = "git pull";
      m = "git switch main";
      k = "kubectl";
    };
  };

  programs.starship = {
    enable = true;
    settings = {
      add_newline = false;
      format = "$directory$git_branch$git_status$cmd_duration$line_break$character";
      character = {
        success_symbol = "[❯](purple)";
        error_symbol = "[❯](red)";
      };
      cmd_duration.format = "[$duration]($style) ";
    };
  };

  # Edit-in-place: the real file stays in my repo, ~/.config just points at it.
  home.file.".config/wezterm".source =
    config.lib.file.mkOutOfStoreSymlink "${dotfiles}/home/.config/wezterm";
  home.file.".config/nvim".source =
    config.lib.file.mkOutOfStoreSymlink "${dotfiles}/home/.config/nvim";
  home.file.".config/herdr".source =
    config.lib.file.mkOutOfStoreSymlink "${dotfiles}/home/.config/herdr";
  # Hammerspoon keys and the typo-fix word list (harper-cli -u); add a word on its own line.
  home.file.".hammerspoon".source =
    config.lib.file.mkOutOfStoreSymlink "${dotfiles}/home/.hammerspoon";
  home.file.".config/harper".source =
    config.lib.file.mkOutOfStoreSymlink "${dotfiles}/home/.config/harper";
  # ~/.claude/settings.json is NOT symlinked: on a work Mac IT writes telemetry
  # env vars (with a token) and security hooks into it. Instead, deep-merge the
  # repo's settings on top of whatever is there, so IT keys survive and no
  # secret ever enters this repo. See VISION.md.
  home.activation.mergeClaudeSettings = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
    settings="$HOME/.claude/settings.json"
    mine="${dotfiles}/home/.claude/settings.json"
    run mkdir -p "$HOME/.claude"
    if [ -L "$settings" ]; then run rm "$settings"; fi
    if [ ! -f "$settings" ]; then run sh -c "echo '{}' > \"$settings\""; fi
    tmp="$(mktemp)"
    ${pkgs.jq}/bin/jq -s '.[0] * .[1]' "$settings" "$mine" > "$tmp"
    run mv "$tmp" "$settings"
  '';

  # Daily snapshot of apps list, configs, Claude memory and repos into ~/Backups/mac-backup,
  # then a dated zip of it to Google Drive (via the Google Drive for desktop app).
  # The script notifies once a week when healthy and after 3 failures in a row.
  launchd.agents.mac-backup = {
    enable = true;
    config = {
      ProgramArguments = [ "/bin/bash" "${dotfiles}/home/bin/mac-backup.sh" ];
      StartCalendarInterval = [ { Hour = 11; Minute = 30; } ];  # launchd catches up after sleep
      ProcessType = "Background";
      StandardOutPath = "/tmp/mac-backup.out";
      StandardErrorPath = "/tmp/mac-backup.err";
    };
  };

  # Pause playing media while Handy dictates, resume after (Handy has no such setting).
  launchd.agents.handy-pause-media = {
    enable = true;
    config = {
      ProgramArguments = [ "/bin/bash" "${dotfiles}/home/bin/handy-pause-media.sh" ];
      RunAtLoad = true;
      KeepAlive = true;
      ThrottleInterval = 30;
      ProcessType = "Background";
    };
  };

  # Slack bridge: lets the captain talk to their Infinitary first mate from Slack
  # direct messages, words only. Needs Node 24+ (mise) and the setup in
  # home/slack-bridge/README.md; without its config file it exits and launchd
  # launchd restarts it every 30 seconds at most.
  launchd.agents.slack-bridge = {
    enable = true;
    config = {
      ProgramArguments = [
        "${config.home.homeDirectory}/.local/share/mise/shims/node"
        "${dotfiles}/home/slack-bridge/bridge.ts"
      ];
      EnvironmentVariables.PATH =
        "/Applications/Infinitary.app/Contents/Resources/axi-bin:/usr/bin:/bin:/usr/sbin:/sbin";
      RunAtLoad = true;
      KeepAlive = true;
      ThrottleInterval = 30;
      ProcessType = "Background";
      StandardOutPath = "${config.home.homeDirectory}/Library/Logs/slack-bridge.log";
      StandardErrorPath = "${config.home.homeDirectory}/Library/Logs/slack-bridge.log";
    };
  };

  # Keep Pi's credential and runtime state local by linking only authored files and directories.
  home.file.".pi/agent/themes".source =
    config.lib.file.mkOutOfStoreSymlink "${dotfiles}/home/.pi/agent/themes";
  home.file.".pi/agent/extensions".source =
    config.lib.file.mkOutOfStoreSymlink "${dotfiles}/home/.pi/agent/extensions";
  home.file.".pi/agent/models.json".source =
    config.lib.file.mkOutOfStoreSymlink "${dotfiles}/home/.pi/agent/models.json";
  home.file.".pi/agent/settings.json".source =
    config.lib.file.mkOutOfStoreSymlink "${dotfiles}/home/.pi/agent/settings.json";

  home.file.".claude/CLAUDE.md".source =
    config.lib.file.mkOutOfStoreSymlink "${dotfiles}/home/AGENTS.md";
  home.file.".codex/AGENTS.md".source =
    config.lib.file.mkOutOfStoreSymlink "${dotfiles}/home/AGENTS.md";
  home.file.".config/opencode/AGENTS.md".source =
    config.lib.file.mkOutOfStoreSymlink "${dotfiles}/home/AGENTS.md";
}
