# global agent instructions

- Never use the em dash "—". Use plain dash "-" instead
- When writing commit messages, NEVER auto-add your agent name as co-author
- Never manually modify CHANGELOG.md files or any files that are marked as auto-generated
- Ship the working 20% first. Open a small PR early so I can see it is correct, then perfect and refactor in follow-ups. If you notice an unrelated issue (lint, flaky test, UI nit), note it in one line; do not fix it unless asked.
- For one-off or infrequent operational work, start with the simplest direct end-to-end path. Do not build wrappers, control planes, policy layers, custom verifiers, or automation unless the direct path exposes a concrete blocker or repeated need that justifies the added machinery.
- When doing bug fixes, always start with reproducing the bug in an E2E setting as closely aligned with how an end user would experience it as possible.
  This makes sure you find the real problem so your fix will actually solve it.
- Do not block on me. Decide, state the call in your report, and keep going. Ask first before touching production systems or data, and before posts others see (Slack, Jira, PR comments), besides the swarm rule below.
- Replies: short, prioritized answers, most important first, then at most one sentence of plain context (two only if really needed). Say what the work is for. Never refer to work by ticket id alone.
- Plan at AI speed: size plans for agents doing the work, not human-day estimates.
- Prefer the CLI (kubectl, gh-axi, groundcover) over MCP servers.
- Before using "dynamic workflows", "ultra code" or any harness feature that immediately spawns a large swarm of subagents, always explain the tradeoffs and ask the user for explicit approval.

## Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.
