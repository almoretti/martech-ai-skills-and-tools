---
name: google-ads-axi
description: >
  Google Ads data through google-ads-axi, a read-only CLI over the Google Ads API (curated GAQL reports plus raw GAQL).
  Use when the user wants Google Ads performance, spend, campaigns, ad groups, ads, keywords, search terms, impression
  share, device / hour / geo / demographic splits, landing pages, conversion tracking, budgets, bidding strategies,
  Performance Max asset groups, recommendations, change history, or MCC account hierarchies, or wants to run a GAQL query.
  Triggers: "Google Ads", "AdWords", "ad spend", "campaign performance", "search terms", "keyword report", "GAQL",
  "impression share", "conversion actions", "MCC", "Performance Max".
---

# google-ads-axi

`google-ads-axi` is an [AXI](https://axi.md): run it and read what it prints. Output is TOON, every view ends with
`help[]` lines naming the next commands, and errors say how to fix them. It only reads.

```bash
google-ads-axi                                    # home: where credentials come from, accessible account ids
google-ads-axi customers --details                # account names, currencies, manager flag
google-ads-axi campaign-stats 1234567890          # last 30 days by campaign, sorted by cost
google-ads-axi search-terms 1234567890 --during LAST_7_DAYS --campaign 111
google-ads-axi keyword-stats --help               # flags, default and extra fields, examples
google-ads-axi query 1234567890 "SELECT campaign.name, metrics.clicks FROM campaign WHERE segments.date DURING LAST_7_DAYS"
google-ads-axi fields search_term_view            # valid fields, metrics and segments for a resource
```

Not installed: from this repository `cd CLI/google-ads-axi && npm install && npm link`.

For a script, add `--json` to a report or `query`: `rows` (always an array), `count`, `more` (true when more rows
exist), `total`; errors are JSON too. Add `--full` so long text is not cut.

## Credentials

Never print them. `google-ads-axi auth` shows where they come from without values. If a command says
`no Google Ads credentials found`, ask the user to run `google-ads-axi auth login --developer-token … --client-id …
--client-secret …` (a browser opens once) or to provide the env vars (`GOOGLE_ADS_DEVELOPER_TOKEN` with
`GOOGLE_ADS_REFRESH_TOKEN`, `GOOGLE_ADS_CLIENT_ID`, `GOOGLE_ADS_CLIENT_SECRET`). For accounts under a manager (MCC),
set `GOOGLE_ADS_LOGIN_CUSTOMER_ID` to the manager id; a `USER_PERMISSION_DENIED` error usually means it is missing.

## Reading the output

- Money columns are already in the account currency (Google's micros divided by 1,000,000): `cost_micros` shows as
  `cost`. The account currency is in `google-ads-axi customer <id>`.
- `count: 50 of 847 total` means more rows exist: raise `--limit`, or narrow with `--campaign`, `--ad-group`, `--where`.
- `0 rows for account … (LAST_30_DAYS, status != REMOVED)` is a real empty result for those filters.
- Lists hide REMOVED items by default; `--status ALL` includes them.
- Performance reports default to `--during LAST_30_DAYS` and include a `totals` row; use `--start/--end` for exact dates
  and `--segments date,device` to split rows.

## Going beyond the reports

`--fields +metrics.ctr,metrics.average_cpc` adds columns; `--fields a,b` replaces them. `--dry-run` prints the GAQL
a report would send, which is a good starting point for `query`. GAQL rules that trip agents: no OR, ORDER BY only on
selected fields, segments in WHERE must be selected (except dates), and enum values are case-sensitive.

## Exit codes

0 success, 1 API or credential error (the message and `help` say what to do), 2 usage error (wrong flag or value; no
request was sent).
