# google-ads-axi

A read-only [AXI](https://axi.md) for the **Google Ads API** (v26), built for AI agents and usable by humans. It is
the agent-first rebuild of `google-ads-cli` and keeps its credentials and commands
([what changed](../../docs/migrating-to-axi.md)).

- **Curated reports**: 39 GAQL reports over accounts, structure (campaigns, ad groups, ads, keywords, budgets,
  bidding strategies, assets, Performance Max asset groups, conversion actions, recommendations), performance
  (campaign / ad group / ad / keyword stats, search terms, impression share, device, hour, geo with country names,
  age, gender, landing pages, conversions by action, audiences, shopping products) and history (change events,
  change status). Small default columns, `--fields` for more.
- **Raw GAQL** with `query`, and **field metadata** from GoogleAdsFieldService with `fields <resource>`.
- **AXI output**: TOON on stdout, a live home view, `help[]` next steps, `count: 50 of 847 total`, explicit empty
  states, long text truncated with its size (`--full`), structured errors with exit codes 0 / 1 / 2.
- **Money in currency units**: Google's micros are divided by 1,000,000 (`cost_micros` → `cost`).

## Install

```bash
cd CLI/google-ads-axi
npm install
npm link            # puts `google-ads-axi` on the PATH
```

## Credentials

Same as `google-ads-cli`, so existing setups keep working. The first source found wins:

1. `--credentials <file>` on any command.
2. `GOOGLE_ADS_ACCESS_TOKEN` + `GOOGLE_ADS_DEVELOPER_TOKEN` (no refresh; tokens last about an hour).
3. `GOOGLE_ADS_REFRESH_TOKEN` + `GOOGLE_ADS_CLIENT_ID` + `GOOGLE_ADS_CLIENT_SECRET` + `GOOGLE_ADS_DEVELOPER_TOKEN`
   (refreshed in memory; suits secret managers that inject env vars).
4. `~/.config/google-ads-cli/credentials.json` (or `$GOOGLE_ADS_CREDENTIALS`), written by `auth login`; an expired
   access token is refreshed and saved back.

```bash
google-ads-axi auth login --developer-token <t> --client-id <id> --client-secret <s> [--login-customer-id <mcc>]
```

No browser on this machine (SSH, a server, a remote session)? Add `--manual` to print a sign-in link to open on any
device; after signing in, the page fails to load `127.0.0.1` (expected). Run the same command with
`--code "<the URL from the address bar>"` instead of `--manual` to finish.

The developer token comes from the API Center of a manager account (https://ads.google.com/aw/apicenter); the OAuth
client is a Desktop app in Google Cloud with the Google Ads API enabled. Service accounts are not supported by Google
Ads. For accounts under a manager, set `GOOGLE_ADS_LOGIN_CUSTOMER_ID` (or `login_customer_id` in the file).

## Use

```bash
google-ads-axi                                        # home: credential source, accessible accounts
google-ads-axi --help                                 # every command
google-ads-axi campaigns 123-456-7890                 # dashes are fine
google-ads-axi campaign-stats 1234567890 --during LAST_7_DAYS --segments date
google-ads-axi keyword-stats 1234567890 --start 2026-11-01 --end 2026-11-30 --ad-group 111 --limit 100
google-ads-axi search-terms 1234567890 --where "metrics.conversions = 0" --order-by "metrics.cost_micros DESC"
google-ads-axi ads 1234567890 --fields +ad_group_ad.ad.responsive_search_ad.headlines --full
google-ads-axi query 1234567890 "SELECT campaign.name, metrics.ctr FROM campaign WHERE segments.date DURING LAST_30_DAYS"
google-ads-axi fields keyword_view
google-ads-axi campaign-stats 1234567890 --dry-run    # print the GAQL, send nothing
```

Shape: `google-ads-axi <command> <customer-id> [<id>…] [--flag value]…`. Set `GOOGLE_ADS_CUSTOMER_ID` to omit the
customer id. Lists hide REMOVED items unless `--status ALL`. Performance reports default to `--during LAST_30_DAYS`,
sort by cost and add a `totals` row. The old command names all still exist (`budgets` and `hierarchy` are short
aliases); unlike `google-ads-cli`, stats reports aggregate over the period by default (add `--segments date` for
daily rows) and output is TOON unless you add `--json`.

`GOOGLE_ADS_API_VERSION` overrides the API version (default `v26`).

### JSON for scripts

`--json` on any report and on `query` prints one JSON document instead of TOON:

```bash
google-ads-axi search-terms 1234567890 --limit 1000 --json
# { "customer": …, "period": …, "totals": {…}, "count": 1000, "more": true, "total": 4210, "rows": [ {…} ] }
```

`rows` is always an array (empty when nothing matched, with the reason in `message`; one item for `campaign`, `ad` and
the other single-item reports), `count` is its length, `more` is true when rows exist beyond the limit and `total` is
how many match. Long text is cut as in TOON: add `--full` when a script needs whole values. Errors are
`{ "error", "code", "help" }` with the same exit codes. `gsec-axi --json` has the same shape, without `total`.

## Agent skill

`skills/google-ads-axi/SKILL.md` teaches an agent when to reach for it and how to read the output. It travels with
the CLI and is not part of the marketplace plugin.

## Development

```bash
npm test                     # mocked API: no credentials or network needed
npm run check:fields -- v26  # check every report field against Google's discovery doc and field pages (network)
```

See `NOTICE` for credits: an AXI rebuild of `google-ads-cli`, a derivative of
[google-ads-open-cli](https://github.com/Bin-Huang/google-ads-open-cli) by Benn Huang (Apache-2.0), built on
[`axi-sdk-js`](https://github.com/kunchenguid/axi) (MIT).
