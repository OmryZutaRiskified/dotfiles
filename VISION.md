# Vision

This repo is the single source of truth for every machine I set up, now and in
the future. A new Mac should go from zero to fully working with:

```bash
git clone https://github.com/OmryZutaRiskified/dotfiles.git ~/dev/dotfiles
cd ~/dev/dotfiles && ./bootstrap.sh
```

## Principles

1. **Declarative over ad-hoc.** If a tool, app, setting or alias matters, it
   lives here. Anything installed by hand is drift, to be ported in or dropped.
2. **Upstream is a feature, not a fork-and-forget.** This is a fork of
   [kunchenguid/dotfiles](https://github.com/kunchenguid/dotfiles). I keep
   tracking it and adopt its improvements by default.
3. **My setup wins on conflict.** An upstream change is adopted unless it
   contradicts my personal setup or flavour (see below). When it does, I keep
   mine and record the divergence.
4. **Work-machine safe.** Nothing here may fight IT/MDM-managed software,
   remove apps I didn't declare, or weaken security tooling.
5. **No secrets in git.** Tokens and credentials live in `~/.zshrc.local`
   (untracked), which `home.nix` sources if present.
6. **Multi-machine ready.** Machine-specific differences (work vs. personal,
   hostname, arch) are expressed as separate hosts or small overrides in the
   flake, not as copies of the whole config.

## Tracking upstream

- Remotes: `origin` = my fork, `upstream` = kunchenguid/dotfiles.
- Periodically: `git fetch upstream && git merge upstream/main` on a branch,
  validate (`nix flake check`, dry-run build), then merge into my main.
- To keep merges painless, put personal changes in additive, clearly
  separated places (my own modules or blocks) rather than rewriting Kun's
  lines, where practical.

### What counts as "contradicting my setup"

Reject or override an upstream change when it:

- removes, replaces or reconfigures a tool, alias, keybinding or default I chose;
- adds a tool or app I explicitly dropped (e.g. the `cc`/`co` aliases);
- conflicts with IT/MDM-managed apps or work-machine constraints;
- changes behaviour destructively (e.g. Homebrew cleanup removing apps).

Everything else (bug fixes, version bumps, new helpers, better structure) is
adopted.

## Deliberate divergences from upstream

Keep this list current; it is the checklist for every upstream merge.

| Area | Upstream | Mine | Why |
|---|---|---|---|
| `homebrew.onActivation.cleanup` | `"zap"` | `"none"` | Work Mac has IT-managed apps outside this config; zap could remove them. |
| User / identity | Kun's | `omry.zuta`, my name and work email | Personal identity. |
| `cc` / `co` aliases | present | removed | Skip permission prompts; not wanted on a work machine. |
| `~/.claude/settings.json` | symlinked to repo | repo settings deep-merged into the existing file | IT writes telemetry (with a token) and hooks into it; a symlink would wipe them. |
| `autoMode` in `~/.claude/settings.json` | none | local only, trusts the work org and keeps work data out of the public repos | Names the employer's org and services; the merge leaves local keys intact, and `tests/claude-settings.test.sh` fails if the repo's settings ever carry it. |
| `home/AGENTS.md` | Kun's agent policy | my own, shorter | Drops Kun's three rules on dev cost, pixel perfection and fixing unrelated lint and flakes for "ship the 20% first, note unrelated issues"; adds reply style, CLI over MCP and when to ask. Keeps his other rules. Work rules (ticket prefix, default epic, prod names) live in untracked `~/.claude/rules/riskified.md`, since this repo is public; that file reaches interactive Claude Code only, not crewmates, Codex or opencode; the first mate keeps the same rules as a private direction and passes them into Riskified briefs. |
