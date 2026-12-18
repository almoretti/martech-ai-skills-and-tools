# ahrefs-axi

A read-only [AXI](https://axi.md) for the **Ahrefs API v3**, built for AI agents and usable by humans.

- **Every read endpoint**: 143 endpoints across 16 tools (Site Explorer, Keywords Explorer, SERP overview,
  competitive analysis, Rank Tracker, Site Audit, Brand Radar, GSC, web and bot analytics, batch analysis, …),
  generated from Ahrefs' published OpenAPI spec. Write operations (projects, keyword lists, social posts) are left out.
- **AXI output**: TOON on stdout, a live home view, `help[]` next steps, row counts, explicit empty states, long text
  truncated with its size (`--full` to see it), structured errors with exit codes 0 / 1 / 2.
- **Unit-aware**: `--limit 20` and small field sets by default, a `units: ~N` estimate on every result, a 24 h cache.

## Install

```bash
cd CLI/ahrefs-axi
npm install
npm link            # puts `ahrefs-axi` on the PATH
export AHREFS_API_KEY=<your Ahrefs API v3 key>
```

API v3 needs an Ahrefs plan with API access. Without it, only the `public` endpoints answer; the home view says so.

## Use

```bash
ahrefs-axi                                      # home: key status, account limits, tools
ahrefs-axi site-explorer                        # endpoints of one tool
ahrefs-axi site-explorer refdomains --help      # flags, defaults, fields, plan, unit cost
ahrefs-axi site-explorer refdomains ahrefs.com --limit 50 --fields domain,domain_rating,traffic_domain
ahrefs-axi keywords-explorer matching-terms "email automation" --country gb
ahrefs-axi serp-overview "best crm software"
ahrefs-axi competitive-analysis content-gap --help
```

Command shape: `ahrefs-axi <tool> <endpoint> [<target|keyword>] [--flag value]…`. Flags are the API's parameters
with dashes (`order_by` → `--order-by`, `select` → `--fields`). A required `date` defaults to today and a required
`country` to `us`.

Aliases from the original `ahrefs-cli` still work: `domain-rating`, `backlinks-stats`, `metrics`, `backlinks`,
`referring-domains`, `anchors`, `pages-by-backlinks`, `organic-keywords`, `top-pages`, `organic-competitors`,
`pages-by-traffic`, `keyword-overview`, `matching-terms`, `related-terms`, `search-suggestions`, `volume-history`.

Cache: `~/.cache/ahrefs-axi` (or `$XDG_CACHE_HOME/ahrefs-axi`), 24 h; `--no-cache` skips it.

## Agent skill

`skills/ahrefs-axi/SKILL.md` teaches an agent when to reach for it and how to spend units carefully. It travels with
the CLI and is not part of the marketplace plugin.

## Development

```bash
npm test                                         # mocked API: no key or network needed
npm run build:spec                               # regenerate src/endpoints.json from https://docs.ahrefs.com/openapi.json
```

Built on [`axi-sdk-js`](https://github.com/kunchenguid/axi). See `NOTICE` for credits.
