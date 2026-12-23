# Martech AI Skills and Tools

[![skills.sh](https://img.shields.io/badge/skills.sh-view%20skills-000000?logo=vercel&logoColor=white)](https://skills.sh/almoretti/martech-ai-skills-and-tools)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

A personal, vendor-neutral collection of **marketing-technology tooling for AI agents** (and humans) —
Claude skills and read-only command-line clients for the martech / adtech stack.

Everything here is generic: no employer-specific accounts, IDs, secrets, or branding. Credentials are
always supplied at runtime (environment variables or local credential files) and are never committed.

## Install (Claude Code)

This repo is a **Claude Code plugin marketplace** shipping two plugins: `martech-ai-skills`, with the
standalone skills under [`skills/`](skills), and `nah`, a ticket-driven build loop under
[`plugins/nah`](plugins/nah). Add the marketplace once, then install either or both:

```
/plugin marketplace add almoretti/martech-ai-skills-and-tools
/plugin install martech-ai-skills@martech-ai
/plugin install nah@martech-ai
```

`nah` depends on the `ponytail` plugin from another marketplace; if Claude Code can't find it, run
`/plugin marketplace add DietrichGebert/ponytail` first.

> **CLI skills are not in either plugin.** Each CLI under [`CLI/`](CLI) ships its own skill
> (`CLI/<name>/skills/`) that installs *with the CLI* — those skills need the CLI binary and
> credentials to work, so they're intentionally not bundled into the marketplace. Install a CLI
> (and its skill) per its own README under `CLI/`. The exception is a skill that spans several CLIs:
> `paid-organic-overlap` is in `martech-ai-skills`, and needs `google-ads-axi` and `gsec-axi` installed and signed in.

**Or via the `skills` CLI** ([skills.sh](https://skills.sh)) — cross-agent (Claude Code, **Codex**,
Cursor, GitHub Copilot, Gemini, OpenCode + 60 more), no registration. It reads this repo's
`.claude-plugin` manifest, so it exposes **exactly the marketplace skills** — the CLI-bundled skills
under `CLI/` are not listed:

```
npx skills@latest add almoretti/martech-ai-skills-and-tools
```

The CLI auto-detects your installed agents; target one explicitly with `-a`, e.g. Codex → `~/.codex/skills/`:

```
npx skills@latest add almoretti/martech-ai-skills-and-tools -a codex
```

_Maintainers:_ `.claude-plugin/plugin.json` and `marketplace.json` are **generated** from the skills
present, the plugins under `plugins/` and the `version` in `package.json`. After changing any of these, run
`npm run build:marketplace` and commit — CI (`marketplace-in-sync`) fails if they drift. See `AGENTS.md`.

## Contents

### `skills/` — Claude skills
| Skill | What it does |
|---|---|
| [`martech-teardown`](skills/martech-teardown) | Reverse-engineer any company's martech stack from public signals and produce a structured, evidence-tagged teardown report — CMS, analytics, CDP, CRM, ads/pixels + a per-platform CAPI matrix, consent, email, enrichment, affiliate, payments — plus how their tracking, identity and ad-measurement work. Static scan + discovery-first browser audit + multi-surface sweep + public enrichment. |
| [`paid-organic-overlap`](skills/paid-organic-overlap) | Join Google Ads search terms with Search Console queries over the same dates to find searches you buy and already rank for, grouped by organic position with cost, conversions and clicks, as candidates to test. **Requires** [`google-ads-axi`](CLI/google-ads-axi) and [`gsec-axi`](CLI/gsec-axi) from this repository, both signed in. |

### `plugins/` — standalone Claude Code plugins
| Plugin | What it does |
|---|---|
| [`nah`](plugins/nah) | Not Another Harness: a ticket-driven build loop. An architect session splits approved work into `tk` tickets, a developer subagent implements them one at a time, and a model from another vendor reviews the result. Start it with `/nah`; roles and models are set per repository in `.nah/protocol.md`. |

### `CLI/` — command-line tools
Clients that pull platform data as [TOON](https://toonformat.dev), built for AI agents; each ships a bundled skill.
`google-ads-axi`, `gsec-axi` and `gtm-axi` also print JSON with `--json`. All are read-only except `gmc-axi` and `gtm-axi`,
which write only with `--yes`; `gtm-axi` edits drafts, saves versions and points environments, never Live.
All authenticate at runtime and carry no secrets. They are **standard CLIs** — no proxy/gateway layer.

Coming from `google-ads-cli`, `microsoft-ads-cli` or `gmc-cli`? They were removed:
[`docs/migrating-to-axi.md`](docs/migrating-to-axi.md) maps every old command to its replacement.

| CLI | Platform | Stack | Auth |
|---|---|---|---|
| [`google-ads-axi`](CLI/google-ads-axi) | Google Ads API (39 GAQL reports + raw GAQL + field metadata) | Node ESM, [AXI](https://axi.md) (TOON output) | OAuth2 + developer token (env, or `~/.config/google-ads-cli/credentials.json`) |
| [`microsoft-ads-axi`](CLI/microsoft-ads-axi) | Microsoft Advertising REST v13 (all 48 report types, from the Reporting WSDL) | Node ESM, [AXI](https://axi.md) (TOON output) | `auth login` browser OAuth2 (Google or Entra), token refresh |
| [`gmc-axi`](CLI/gmc-axi) | Google Merchant API v1 (130 methods from the discovery docs; writes need `--yes`) | Node ESM, [AXI](https://axi.md) (TOON output) | Google OAuth (login, service account or ADC) |
| [`gsec-axi`](CLI/gsec-axi) | Google Search Console (performance, compare, striking distance, low CTR, cannibalization, URL Inspection, sitemaps) | Node ESM, [AXI](https://axi.md) (TOON output) | Google OAuth (login, service account or ADC) |
| [`ga4-axi`](CLI/ga4-axi) | Google Analytics 4, read-only (ready-made and custom reports, compare, realtime, field search, property settings) | Node ESM, [AXI](https://axi.md) (TOON output) | Google OAuth (login, service account or ADC) |
| [`gtm-axi`](CLI/gtm-axi) | Google Tag Manager API v2 (tags, triggers, variables and versions of a container, edits to drafts, versions and environments with `--yes`, never to Live, preview links, which tags fire on a page (experimental, needs Playwright), what changed between two versions, things to check, or an export file with no sign-in; secrets hidden) | Node ESM, [AXI](https://axi.md) (TOON output) | Google OAuth (login, service account or ADC) |
| [`ahrefs-axi`](CLI/ahrefs-axi) | Ahrefs API v3 (143 read endpoints, from the OpenAPI spec) | Node ESM, [AXI](https://axi.md) (TOON output) | `AHREFS_API_KEY` env |

Install dependencies fresh per each tool's own `README.md` (`npm i` / `pnpm i` / Python env) — build
output and dependencies are intentionally not committed.

## Open-source attribution

Some of these tools are derivative works of, or were inspired by, open-source projects — credit where due:

- **`google-ads-axi`** — AXI rebuild of `google-ads-cli`, a derivative of [google-ads-open-cli](https://github.com/Bin-Huang/google-ads-open-cli) by Benn Huang (Apache-2.0); built on [axi-sdk-js](https://github.com/kunchenguid/axi) (MIT).
- **`microsoft-ads-axi`** — AXI rebuild of this repository's former `microsoft-ads-cli`, itself a rebuild of [microsoft-ads-cli](https://github.com/Bin-Huang/microsoft-ads-cli) by Benn Huang (Apache-2.0); built on [axi-sdk-js](https://github.com/kunchenguid/axi) (MIT).
- **`gmc-axi`** — AXI rebuild of `gmc-cli`, whose endpoint conventions were mapped out by studying [kiwoongeom/gmc-mcp](https://github.com/kiwoongeom/gmc-mcp) (MIT; no code copied); built on [axi-sdk-js](https://github.com/kunchenguid/axi) (MIT).
- **`ahrefs-axi`** — inspired by [gxbvc/ahrefs-cli](https://github.com/gxbvc/ahrefs-cli) (command set and names, kept as aliases; no code copied, it has no licence); built on [axi-sdk-js](https://github.com/kunchenguid/axi) (MIT).
- **`ga4-axi`**, **`gtm-axi`** — built on [axi-sdk-js](https://github.com/kunchenguid/axi) (MIT).

Upstream licenses are retained in each tool's `LICENSE`/`NOTICE`.

## Roadmap

Tracked in [issues](https://github.com/almoretti/martech-ai-skills-and-tools/issues). Notably:
automated versioned releases + CHANGELOG via [Changesets](https://github.com/changesets/changesets)
once the skill set grows ([#1](https://github.com/almoretti/martech-ai-skills-and-tools/issues/1)) —
for now, releases are a manual `version` bump in `package.json` (see `AGENTS.md`).

## License

MIT for the original work in this repo; vendored CLIs retain their upstream licenses. See [`LICENSE`](LICENSE).

## Responsible use

The `martech-teardown` skill is a **competitive-intelligence** tool built on passive, public signals
(page source, DNS, sitemaps, and observing what a site loads in a normal browser). It does not log in,
submit forms, hit private APIs, or scrape behind paywalls. Use it accordingly.
