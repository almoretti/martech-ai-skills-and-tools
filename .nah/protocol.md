# NAH run protocol: martech-ai-skills-and-tools

The architect reads this file at the start of every NAH run in this repository and runs each role as written here.
It wins over the plugin's shipped defaults (`agents/*.md` `model:`, `roles/models.env`, `<repo>/.nah/models.env`).
Change it only on the user's instruction, then update `Confirmed`.

Confirmed: 2026-12-09 by the repository owner (first protocol; the setup NAH 1.0.24 ships with)

## Architect

| Host | Model | Subagents |
|---|---|---|
| Claude Code | Claude (the session's model) | native: Agent tool, `nah:nah-<role>` |

## Roles

| Role | Runner | Model | Effort | Call |
|---|---|---|---|---|
| developer | claude-subagent | opus | medium | Agent `nah:nah-developer` |
| code-reviewer | codex | codex default | — | `scripts/codex-role.sh code-reviewer` |
| code-reviewer (back-up) | pi | openai-codex/gpt-6.1-sol | high | `scripts/pi-role.sh code-reviewer --model openai-codex/gpt-6.1-sol --thinking high` |
| contrarian | claude-subagent | opus | high | Agent `nah:nah-contrarian` |
| oracle | claude-subagent | opus | high | Agent `nah:nah-oracle` |
| judge | claude-subagent | opus | high | Agent `nah:nah-judge` |
| repo-scout | claude-subagent | haiku | medium | Agent `nah:nah-repo-scout` |
| diff-summarizer | claude-subagent | haiku | medium | Agent `nah:nah-diff-summarizer` |
| test-runner | claude-subagent | haiku | low | Agent `nah:nah-test-runner` |
| integrator | claude-subagent | sonnet | high | Agent `nah:nah-integrator` (only with `.nah/integrator.md`) |
| documenter | claude-subagent | opus | medium | Agent `nah:nah-documenter` (only with `.nah/docs.md`) |

Cross-vendor check: developer Anthropic, code-reviewer OpenAI. Holds.

## Tools on this machine (checked 2026-12-09)

| CLI | Present | Signed in | Used for |
|---|---|---|---|
| claude | yes | yes | architect host |
| codex | yes (0.169.0) | yes (ChatGPT) | code-reviewer |
| pi | yes | anthropic, openai | back-up reviewer |
| opencode | yes (1.18.4) | not checked | not used |
| gemini | no | — | — |
| grok | no | — | — |
| muse (Meta Muse Code) | no | — | — |
