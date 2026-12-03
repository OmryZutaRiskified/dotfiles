# Project notes for agents

This is Omry's fork of kunchenguid/dotfiles. Read `VISION.md` before merging upstream changes or changing config: it defines what to adopt from upstream and lists deliberate divergences.

Deliberate decisions in this repo - do NOT silently revert them:

- `homebrew.onActivation.cleanup = "none"` in `configuration.nix` is intentional in this fork (upstream uses `"zap"`). This is a work Mac with software outside this config, so a switch must never uninstall anything. Do not change it back to `zap` or `uninstall` when merging upstream.
- Never commit `.no-mistakes/` validation evidence to this public repo. `.no-mistakes/` is gitignored; if a validation pipeline stages evidence into a branch, drop it before merging.

## Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.
