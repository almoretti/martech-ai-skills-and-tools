# MartechAITools — martech skills & CLIs for AI agents

A personal, vendor-neutral collection of marketing-technology tooling for AI agents (and humans).
Three kinds of tool live here, one per subfolder:

- **`skills/`** — Claude skills (self-contained instruction packages: `SKILL.md` + bundled scripts/references/assets).
- **`plugins/`** — standalone Claude Code plugins (`nah`, a ticket-driven build loop).
- **`CLI/`** — standalone command-line tools (ad-platform, merchant, search and analytics clients), each installable on its own.

Everything here is generic and personal — no employer-specific accounts, secrets, or branding.
Credentials are always supplied at runtime (env vars / local credential files), never committed.

---

## skills/

### `martech-teardown`
Reverse-engineer any company's marketing-technology stack from public signals and produce a
structured teardown report — what tools they run across every martech space (CMS, analytics, CDP,
CRM, ads/pixels, consent, email, enrichment, affiliate, payments) and how their tracking, identity,
and ad-measurement work.
- **How it works:** static passive scan (`scripts/stack_scan.sh` — curl + GTM container + DNS/SPF/DKIM
  + sitemap) → discovery-first browser audit (`scripts/tracking_audit.mjs` — Playwright; captures the
  dataLayer, every host, first-party-proxied analytics, cookies, and a per-platform CAPI matrix) →
  multi-surface sweep (docs/careers/help/status/pricing) → public enrichment (job posts + case studies)
  → evidence-tagged report (`references/report-structure.md`, neutral HTML template in `assets/`).
- **Principle:** discovery over checklist — capture everything and classify; never read "0 hits" as
  "no tracking"; tag every claim Confirmed / Inferred / Assumed with its evidence.
- **Entry point:** `skills/martech-teardown/SKILL.md`.

### `paid-organic-overlap`
Join Google Ads search terms with Search Console queries to find searches a site buys and already ranks for.
- **Requires:** `google-ads-axi` and `gsec-axi` from this repository, both signed in.
- **How it works:** `scripts/overlap.mjs` (no dependencies) checks both CLIs, reads the same dates from each through
  `--json`, joins on the normalised query and prints four groups by organic position.
- **Principle:** overlap is a candidate for a test, not proof that ads can go.
- **Entry point:** `skills/paid-organic-overlap/SKILL.md`; tests in `test/` (`npm test`).

---

## plugins/

### `nah`
Not Another Harness: a ticket-driven build loop with cross-vendor code review. An architect session splits
approved work into `tk` tickets, a developer subagent implements them one at a time, and a model from another
vendor reviews the result. Roles and models are set per repository in `.nah/protocol.md`.
- **Install:** `/plugin install nah@martech-ai` (after adding the marketplace, see the notes below).
- **Entry point:** `plugins/nah/skills/nah/SKILL.md`.

---

## CLI/

Clients that pull data from ad / merchant / search platforms as TOON (`google-ads-axi`, `gsec-axi` and `gtm-axi` also as `--json`) —
built for AI agents, each with a bundled skill under its own `skills/` folder. Read-only except `gmc-axi` and `gtm-axi`,
which write only with `--yes`; `gtm-axi` edits drafts, saves versions and points environments, never Live. All authenticate at runtime; none carries secrets. `docs/migrating-to-axi.md` maps the commands of the
removed `google-ads-cli`, `microsoft-ads-cli` and `gmc-cli`.

| CLI | Platform | Stack | Auth |
|---|---|---|---|
| `google-ads-axi` | Google Ads API: 39 GAQL reports, raw GAQL, field metadata | Node ESM + `axi-sdk-js` (AXI, TOON output) | OAuth2 + developer token (env, or `~/.config/google-ads-cli/credentials.json`) |
| `microsoft-ads-axi` | Microsoft Advertising REST v13, 48 report types (from the Reporting WSDL) | Node ESM + `axi-sdk-js` (AXI, TOON output) | `auth login` browser OAuth2 (Google or Entra) with token refresh (`~/.config/microsoft-ads-cli/credentials.json`) |
| `gmc-axi` | Google Merchant API v1, 130 methods (from the discovery docs), guarded writes | Node ESM + `axi-sdk-js` (AXI, TOON output) | Google OAuth (login saved in `~/.config/gmc-cli/credentials.json`, service account, ADC) |
| `gsec-axi` | Google Search Console: performance reports, derived SEO insights, URL Inspection, sitemaps | Node ESM + `axi-sdk-js` (AXI, TOON output) | Google OAuth (login, service account, ADC) |
| `ga4-axi` | Google Analytics 4, read-only: ready-made and custom reports, compare, realtime, field search, property settings | Node ESM + `axi-sdk-js` (AXI, TOON output) | Google OAuth (login, service account, ADC) |
| `gtm-axi` | Google Tag Manager API v2: tags, triggers, variables and versions of a container, edits to drafts, versions and environments with `--yes`, never to Live, preview links, which tags fire on a page (experimental, needs Playwright), what changed between two versions, things to check, or an export file; secrets hidden | Node ESM + `axi-sdk-js` (AXI, TOON output) | Google OAuth (login, service account, ADC) |
| `ahrefs-axi` | Ahrefs API v3, every read endpoint (generated from the OpenAPI spec) | Node ESM + `axi-sdk-js` (AXI, TOON output) | `AHREFS_API_KEY` env |

Each is a **standard CLI** — no proxy/gateway/broker layer. Build/run per its own README
(`CLI/<name>/README.md`). `node_modules`, build output, virtualenvs and any secrets were intentionally
excluded from this copy — install deps fresh (`npm i` / `pnpm i` / `uv`/`pip`).

---

## Open-source attribution

These tools are derivative works / were inspired by open-source projects — credit where due:

- **`google-ads-axi`** — AXI rebuild of `google-ads-cli`, a derivative of **[google-ads-open-cli](https://github.com/Bin-Huang/google-ads-open-cli)**
  by Benn Huang, Apache-2.0. See `CLI/google-ads-axi/NOTICE`.
- **`microsoft-ads-axi`** — AXI rebuild of this repository's former `microsoft-ads-cli`, itself a rebuild of **[microsoft-ads-cli](https://github.com/Bin-Huang/microsoft-ads-cli)**
  by Benn Huang, Apache-2.0. See `CLI/microsoft-ads-axi/NOTICE`.
- **`gmc-axi`** — AXI rebuild of `gmc-cli`, whose endpoint conventions were mapped out by studying
  **[kiwoongeom/gmc-mcp](https://github.com/kiwoongeom/gmc-mcp)** (MIT, no code copied). See `CLI/gmc-axi/NOTICE`.
- **`ahrefs-axi`** — inspired by **[gxbvc/ahrefs-cli](https://github.com/gxbvc/ahrefs-cli)** (no licence, so no code copied; its command names live on as aliases); built on **[axi-sdk-js](https://github.com/kunchenguid/axi)** (MIT). See `CLI/ahrefs-axi/NOTICE`.

Upstream licenses are retained in each tool's `LICENSE`/`NOTICE`.

---

## Notes for Claude working here
- Each subfolder is its own self-contained tool — read its `SKILL.md` / `README.md` before changing it.
- Keep everything **generic**: no employer accounts, IDs, tokens, or branding. Credentials stay at runtime.
- When adding a tool that derives from OSS, add its attribution to the tool's `NOTICE` **and** the list above.
- A skill for one CLI ships with it under `CLI/<name>/skills/` and is not in the marketplace. The exception: a skill
  spanning several CLIs goes in `skills/` and is bundled, when its `SKILL.md` declares them as requirements.
- New skills go in `skills/<name>/`; new CLIs go in `CLI/<name>/`; standalone plugins go in `plugins/<name>/`.
- The repo is a **Claude Code plugin marketplace**: `.claude-plugin/` is *generated* from the
  skills under `skills/` and the plugins under `plugins/`. After adding/renaming/removing either, run
  `node scripts/build-marketplace.mjs` and commit — the `marketplace-in-sync` GitHub Action fails if
  it drifts. Install flow: `/plugin marketplace add almoretti/martech-ai-skills-and-tools` →
  `/plugin install martech-ai-skills@martech-ai` and/or `/plugin install nah@martech-ai`.
