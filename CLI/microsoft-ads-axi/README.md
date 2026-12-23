# microsoft-ads-axi

A read-only [AXI](https://axi.md) for the **Microsoft Advertising (Bing Ads) REST API v13**, built for AI agents
and usable by humans. It is the AXI rebuild of `microsoft-ads-cli`, with the same login and credentials file,
every one of its commands, and wider coverage ([what changed](../../docs/migrating-to-axi.md)).

- **AXI output**: TOON on stdout, a live home view (auth status and your accounts), `help[]` next steps, counts
  (`50 of 847 total`), explicit empty states, long text truncated with its size (`--full`), structured errors with
  exit codes 0 / 1 / 2, unknown flags and bad values rejected before any request.
- **Every report type**: `report <type>` covers all 48 Reporting Service v13 types (search terms, geographic,
  age/gender, audiences, ad extensions, share of voice, Shopping products, asset groups, budget summary, …). Valid
  columns are generated from Microsoft's published WSDL, so a typo fails locally with the list of valid columns.
- **Read-only**: no write operation exists; the `api` escape hatch refuses anything that is not a query.

## Install

```bash
cd CLI/microsoft-ads-axi
npm install
npm link            # puts `microsoft-ads-axi` on the PATH
```

## Sign in

```bash
microsoft-ads-axi auth login --developer-token <token> --client-id <entra-app-id>
# Signed in to Microsoft Advertising with a Google account:
microsoft-ads-axi auth login --identity-provider google --developer-token <token> \
  --client-id <id>.apps.googleusercontent.com --client-secret <secret>
```

No browser on this machine (SSH, a server, a remote session)? Add `--manual` to print a sign-in link to open on any
device; after signing in, the page fails to load `localhost` (expected). Run the same command with
`--code "<the URL from the address bar>"` instead of `--manual` to finish.

- **Developer token**: [Microsoft Advertising Developer Portal](https://developers.ads.microsoft.com/Account).
- **Client ID**: your own Entra app registration (App registrations → New → Authentication → *Mobile and desktop
  applications*, redirect URI `http://localhost`; no secret needed). No client ID ships with this tool.
- Optional `--account-id` / `--customer-id` save defaults, so the account ID can be left off commands.
- `--no-browser` prints the sign-in URL instead of opening it.

Credentials are saved to `~/.config/microsoft-ads-cli/credentials.json` (the file `microsoft-ads-cli` used) and
the access token refreshes on use. Alternatives: `--credentials <path>` or `MICROSOFT_ADS_CREDENTIALS`, or
`MICROSOFT_ADS_ACCESS_TOKEN` + `MICROSOFT_ADS_DEVELOPER_TOKEN` (no refresh). `microsoft-ads-axi auth status` shows
where credentials come from without a network call.

## Commands

| Area | Commands |
| --- | --- |
| Account | `user`, `accounts`, `account`, `account-hierarchy`, `customers`, `customer` |
| Structure | `campaigns`, `campaign`, `campaign-budgets`, `bid-strategies`, `ad-groups`, `ad-group`, `ads`, `ad`, `keywords`, `asset-groups` |
| Targeting | `targets` (campaign criteria), `ad-group-targets`, `negative-keywords`, `negative-keyword-items`, `negative-sites`, `audiences`, `user-lists` |
| Assets | `extensions`, `extension-associations`, `labels`, `experiments` |
| Tracking | `conversion-goals`, `uet-tags` |
| Insights | `recommendations`, `budget-opportunities`, `keyword-ideas` |
| Reports | `campaign-stats`, `ad-group-stats`, `ad-stats`, `keyword-stats`, `search-terms`, `report [<type>]`, `report-status`, `report-download` |
| Other | `auth login`, `auth status`, `api <service> <path> --body <json>` |

```bash
microsoft-ads-axi                                        # home
microsoft-ads-axi campaigns 987654321 --type Search --status Active
microsoft-ads-axi keywords 987654321 <ad-group-id> --fields Id,Text,MatchType,Bid.Amount,EditorialStatus
microsoft-ads-axi targets 987654321 <campaign-id> --type Device
microsoft-ads-axi keyword-ideas 987654321 "running shoes" --location 190
microsoft-ads-axi campaign-stats 987654321 --start 2026-01-01 --end 2026-01-31 --segments device
microsoft-ads-axi report share-of-voice 987654321 --period Last30Days --granularity Summary
microsoft-ads-axi report call-detail --help              # columns of a type without defaults
microsoft-ads-axi report call-detail 987654321 --columns CampaignName,StartTime,Duration,City
```

Every command has `--help` with its defaults and examples. Lists show 50 rows (`--limit N`) and a few fields
(`--fields a,b.c` or `--fields all`). Reports default to `--period LastSevenDays` and `--granularity Daily`; `--async`
submits only and prints the report ID for `report-status` / `report-download`. The `microsoft-ads-cli` form
`report <account> --type <XReportRequest> --columns … --start … --end …` still works.

Report values are strings from Microsoft's CSV; money is in the account currency (not micros).

## Agent skill

`skills/microsoft-ads-axi/SKILL.md` teaches an agent when to reach for it and how to use it. It travels with the CLI
and is not part of the marketplace plugin.

## Development

```bash
npm test                  # mocked API and auth: no credentials or network needed
npm run build:reports     # regenerate src/reports.json from Microsoft's Reporting Service v13 WSDL
```

Built on [`axi-sdk-js`](https://github.com/kunchenguid/axi). Apache-2.0; see `LICENSE` and `NOTICE` for credits.
