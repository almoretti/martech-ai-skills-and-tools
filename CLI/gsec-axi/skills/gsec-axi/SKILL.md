---
name: gsec-axi
description: >
  Google Search Console data through gsec-axi. Use when the user asks about their site's Google search
  performance: top queries and pages, clicks/impressions/CTR/position, traffic changes between periods,
  striking-distance keywords, low-CTR titles to rewrite, keyword cannibalization, index status of a URL
  (URL Inspection), or sitemaps. Triggers: "Search Console", "GSC", "organic clicks", "impressions",
  "average position", "why did traffic drop", "is this page indexed", "striking distance", "cannibalization".
---

# gsec-axi

`gsec-axi` is an [AXI](https://axi.md): run it and read what it prints. Output is TOON, every view ends with
`help[]` lines naming the next commands, and errors say how to fix them.

```bash
gsec-axi                                        # home: auth and the properties this account sees
gsec-axi top-queries example.com                # a bare domain is matched to its property
gsec-axi compare sc-domain:example.com --by page   # last 28 days vs the 28 before, biggest click changes
gsec-axi opportunities example.com              # positions 5-20 with real impressions
gsec-axi low-ctr example.com                    # CTR far below the site's own median at that position
gsec-axi cannibalization example.com            # queries split across several of your pages
gsec-axi page-queries example.com https://example.com/pricing
gsec-axi inspect example.com https://example.com/new-page
gsec-axi query example.com --dimensions query,page --filter "country equals gbr" --days 90
```

Not installed: from this repository `cd CLI/gsec-axi && npm install && npm link`.

For a script, add `--json` to a performance command (`query`, `top-queries`, `page-queries`, …; not the insights):
`rows` (always an array), `count`, `more` (true when more rows exist); errors are JSON too.

## Reading the numbers

- The default range is the 28 days ending 3 days ago (final data). `--data-state all` adds the fresh, partial days.
- `totals` is the property total from Google. It is larger than the sum of the rows, because Google hides
  rare (anonymised) queries: say so when the user adds rows up.
- `ctr` is a percentage; `position` is the average position (lower is better). In `compare`, a positive
  `position_change` means the page moved up.
- Filters: `--filter "<dimension> <operator> <value>"`, repeatable (AND). Dimensions query, page, country (ISO-3,
  lower case: `gbr`), device, date, searchAppearance; operators equals, !equals, contains, !contains, regex, !regex.

## Auth

First match: `GSC_SERVICE_ACCOUNT_KEY` (the service account must be a user of the property), `GSC_OAUTH_TOKEN`, the
file `gsec-axi auth login` saves, Application Default Credentials. `auth login` opens a browser, so the user runs it.
`GSC_SITE` sets a default property.

## Writes

`submit-sitemap`, `delete-sitemap` and `add-site` refuse to run without `--yes`; run them with `--dry-run` first and
send only when the user asked. They need a login with `auth login --write`.

## Exit codes

0 success, 1 API or auth error, 2 usage error (nothing was sent).
