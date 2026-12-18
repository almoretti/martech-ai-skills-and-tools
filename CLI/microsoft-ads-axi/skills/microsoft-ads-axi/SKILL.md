---
name: microsoft-ads-axi
description: >
  Microsoft Advertising (Bing Ads) data through microsoft-ads-axi, a read-only CLI over the Microsoft Advertising
  REST API v13. Use when the user wants Microsoft/Bing ad performance, campaign / ad group / ad / keyword stats,
  search terms, geographic, age-gender, audience, ad extension, share-of-voice or Shopping product reports, account
  structure, audiences, negative keywords, targeting, UET tags and conversion goals, recommendations or keyword ideas.
  Triggers: "Microsoft Ads", "Bing Ads", "Microsoft Advertising", "bing ad performance", "microsoft campaign stats",
  "microsoft ad spend", "bing search terms", "bing keywords", "UET tag", "microsoft conversion goals",
  "microsoft shopping ads", "microsoft performance max", "impression share on bing".
---

# microsoft-ads-axi

`microsoft-ads-axi` is an [AXI](https://axi.md): run it and read what it prints. Output is TOON, every view ends
with `help[]` lines naming the next commands, and errors say how to fix them. It only reads.

```bash
microsoft-ads-axi                                    # home: auth status + the user's ad accounts
microsoft-ads-axi campaigns 987654321                # campaigns (Id, Name, Status, type, budget)
microsoft-ads-axi ad-groups 987654321 <campaign-id>  # walk down: ad-groups → ads / keywords
microsoft-ads-axi campaign-stats 987654321 --period Last30Days --granularity Summary
microsoft-ads-axi search-terms 987654321 --start 2026-01-01 --end 2026-01-31
microsoft-ads-axi report                             # every report type; `report <type> --help` lists its columns
microsoft-ads-axi <command> --help                   # flags, defaults, examples
```

Not installed: from this repository `cd CLI/microsoft-ads-axi && npm install && npm link`.

## Auth

Credentials live in `~/.config/microsoft-ads-cli/credentials.json` (shared with microsoft-ads-cli) and refresh
themselves. If the home view says `missing` or a command fails with `AUTH_REQUIRED` / `AUTH_EXPIRED`, ask the user to
run the `auth login …` command the error prints: it opens a browser, so the user does it, not you. Never print or
copy the credentials file. `MICROSOFT_ADS_ACCESS_TOKEN` + `MICROSOFT_ADS_DEVELOPER_TOKEN` also work (no refresh).

## Working rules

- Most commands take the ad account ID first; when the user saved a default (`auth login --account-id`), it can be
  left out. Get IDs from `accounts`, then `campaigns`, then `ad-groups`.
- Lists show 50 rows and a few fields: `--limit N`, `--fields a,b.c` (dotted paths) or `--fields all`.
- Reports run synchronously (submit, poll, download; progress on stderr). Default range is `LastSevenDays` and
  granularity `Daily`; use `--granularity Summary` for one row per entity. Report values are CSV strings; money is
  in the account currency, not micros.
- Types without default columns need `--columns`; the type's `--help` lists every valid column, and a bad column is
  rejected before any request.
- `0 rows … (no delivery in the range)` is a real answer, not an error.
- Anything not covered: `microsoft-ads-axi api <service> <path> --body '<json>'` (read operations only).

## Exit codes

0 success, 1 API, auth or report error (the message and `help` say what to do), 2 usage error (a wrong flag, value,
column or argument; nothing was sent).
