# AGENTS.md — contributing to this repo

How this repo is organized and how to add/change a tool so everything stays consistent.

## Layout
- `skills/<name>/` — self-contained Claude skills (a `SKILL.md` plus bundled `scripts/`/`references/`/`assets/`).
- `CLI/<name>/` — standalone command-line tools; each may ship its own skill under `CLI/<name>/skills/<name>/`.
- `plugins/<name>/` — standalone Claude Code plugins, each with its own `.claude-plugin/plugin.json` (`nah`, the ticket-driven build loop).
- `docs/` — `migrating-to-axi.md`: from the removed `google-ads-cli`, `microsoft-ads-cli` and `gmc-cli` to the AXI tools.
- `.claude-plugin/` — **generated** — the `martech-ai-skills` plugin (`plugin.json`) and the marketplace that lists every plugin (`marketplace.json`).
- `scripts/` — `build-marketplace.mjs` (regenerates the manifests), `list-skills.sh`.

## The repo is a Claude Code plugin marketplace
It ships two plugins: `martech-ai-skills`, which includes **only the skills under `skills/`**, and `nah`, from `plugins/nah/`.
CLI skills (under `CLI/<name>/skills/`) are **not** bundled — they ship with, and are installed alongside,
their CLI, because they need the CLI binary + credentials to do anything. **The exception:** a skill that spans
several CLIs belongs to no single one, so it may be bundled under `skills/` when its `SKILL.md` declares those CLIs as
requirements near the top, with install steps (`paid-organic-overlap`). Install the plugins:
```
/plugin marketplace add almoretti/martech-ai-skills-and-tools
/plugin install martech-ai-skills@martech-ai
/plugin install nah@martech-ai
```

## Adding / renaming / removing a skill
1. **Marketplace skill** → put it under `skills/<name>/` with a `SKILL.md` (`name` + `description` frontmatter).
   **CLI skill** → put it under `CLI/<name>/skills/<name>/`; it travels with the CLI and is *not* added to the marketplace.
   **Skill spanning several CLIs** → `skills/<name>/`, with those CLIs declared as requirements (see above).
2. Regenerate the manifests: `npm run build:marketplace` (or `node scripts/build-marketplace.mjs`).
   This scans `skills/` and `plugins/` (**not `CLI/`**) and rewrites `.claude-plugin/plugin.json` + `marketplace.json` — never hand-edit them.
3. Add a row to `README.md`.
4. Commit. CI (`marketplace-in-sync`) regenerates and **fails if either manifest is stale**.

## Changing a standalone plugin
`marketplace.json` copies each plugin's `name` and `description` from `plugins/<name>/.claude-plugin/plugin.json`.
Run `npm run build:marketplace` after changing either or adding a plugin, and commit the result; same CI check.

## Versioning (so installed users get updates)
Claude uses `plugin.json`'s `version` to decide when to show an update. For `martech-ai-skills`
the single source of truth is **`package.json`'s `version`** — the generator copies it into `plugin.json`. To ship an update:
1. Bump `version` in `package.json`.
2. `npm run build:marketplace` (propagates it to `plugin.json`).
3. Commit + push.

A standalone plugin has its own version: bump it in `plugins/<name>/.claude-plugin/plugin.json`.

(If you later want automated releases + CHANGELOG, add `@changesets/cli` and a `release.yml` — the same
setup Matt Pocock's `mattpocock/skills` uses. Not wired up yet; the manual bump above is enough for now.)

## Validate
`npm test` runs the tests of the bundled skills' scripts, kept in `test/` so they stay out of the skill folders.
If you have the Claude CLI: `claude plugin validate . --strict` after touching a manifest or skill.

## Keep it generic
No employer accounts, IDs, tokens, or branding anywhere. Credentials are supplied at runtime only.
When a tool derives from OSS, credit it in the tool's `NOTICE` **and** the README attribution list.
