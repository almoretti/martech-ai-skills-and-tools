# Moving from google-ads-cli, microsoft-ads-cli and gmc-cli to the AXI tools

The three older CLIs were removed from this repository in December 2026:

| Removed | Use instead |
|---|---|
| `google-ads-cli` | [`google-ads-axi`](../CLI/google-ads-axi) |
| `microsoft-ads-cli` | [`microsoft-ads-axi`](../CLI/microsoft-ads-axi) |
| `gmc-cli` (command `gmc`) | [`gmc-axi`](../CLI/gmc-axi) |

> **Not yet run against live accounts.** The three replacements are tested with mocked APIs only. Compare a few results
> with a source you trust before you depend on them, and preview every `gmc-axi` write with `--dry-run`.

The last commit pushed before the removal is `449ab5dc95e2bcd3fdb1eb13f22b73026d0f9ab7`. The old source is there:
[`google-ads-cli`](https://github.com/almoretti/martech-ai-skills-and-tools/tree/449ab5dc95e2bcd3fdb1eb13f22b73026d0f9ab7/CLI/google-ads-cli),
[`microsoft-ads-cli`](https://github.com/almoretti/martech-ai-skills-and-tools/tree/449ab5dc95e2bcd3fdb1eb13f22b73026d0f9ab7/CLI/microsoft-ads-cli),
[`gmc-cli`](https://github.com/almoretti/martech-ai-skills-and-tools/tree/449ab5dc95e2bcd3fdb1eb13f22b73026d0f9ab7/CLI/gmc-cli).
The `gmc-cli` package already on PyPI is unchanged and gets no updates.

## What stays the same

Saved logins keep working. The credential files have not moved:

- `~/.config/google-ads-cli/credentials.json`
- `~/.config/microsoft-ads-cli/credentials.json`
- `~/.config/gmc-cli/credentials.json`

The environment variables the old CLIs read keep their names. Install each new tool from its folder with `npm install && npm link`,
and replace the old agent skill with the one in the tool's `skills/` folder.

Old commands linked or installed from a checkout of this repository stop working once you pull. Remove them:
`npm uninstall -g google-ads-cli microsoft-ads-cli` and `pipx uninstall gmc-cli`.

## Differences in all three

- **Output is TOON, not JSON.** Only `google-ads-axi` has `--json` here, on its reports and on `query` (`gsec-axi` has it
  too). `microsoft-ads-axi` and `gmc-axi` have no JSON output, so a script that pipes them to `jq` must be rewritten.
- **`--format json|compact` is gone** (Google and Microsoft).
- **Flags go after the command**: `google-ads-axi campaigns 1234567890 --credentials f.json`, not before it. This
  includes `--credentials`, `--merchant-id` and `--dry-run`. `gmc-axi raw` takes no `--merchant-id`: its path names the account.
- **Fewer columns and rows by default.** Add columns with `--fields`, rows with `--limit`, and `--full` for long text,
  which is otherwise cut (after 500 characters; 300 in `microsoft-ads-axi`). The output says when more rows exist.
- **Errors go to stdout**, with exit code 1 for API, credential and configuration errors and 2 for a wrong command, flag
  or value. The old CLIs wrote errors to stderr.

## google-ads-cli → google-ads-axi

Every command keeps its name, its ids and its flags; replace the program name.

| Old command | New command | Notes |
|---|---|---|
| `auth login` | `auth login` | Same flags, plus `--manual` / `--code` and `--login-customer-id` |
| `customers` | `customers` | Prints ids; `--details` adds names. No `--json` |
| `customer <customer-id>` | the same | |
| `account-hierarchy <customer-id>` | the same | 200 rows unless `--limit`; was unlimited |
| `campaigns <customer-id>` | the same | REMOVED hidden |
| `campaign <customer-id> <campaign-id>` | the same | |
| `campaign-budgets <customer-id>` | the same | REMOVED hidden |
| `ad-groups <customer-id>` | the same | REMOVED hidden |
| `ad-group <customer-id> <ad-group-id>` | the same | |
| `ads <customer-id>` | the same | REMOVED hidden |
| `ad <customer-id> <ad-group-id> <ad-id>` | the same | |
| `keywords <customer-id>` | the same | REMOVED hidden |
| `negative-keywords <customer-id>` | the same | REMOVED hidden |
| `audiences <customer-id>` | the same | Now covers a period, by default the last 30 days |
| `user-lists <customer-id>` | the same | |
| `assets <customer-id>` | the same | |
| `extensions <customer-id>` | the same | REMOVED hidden |
| `conversion-actions <customer-id>` | the same | REMOVED hidden |
| `campaign-stats <customer-id>` | `campaign-stats <customer-id> --segments date` | See "Stats" below |
| `ad-group-stats <customer-id>` | `ad-group-stats <customer-id> --segments date` | See "Stats" below |
| `ad-stats <customer-id>` | `ad-stats <customer-id> --segments date` | See "Stats" below |
| `keyword-stats <customer-id>` | `keyword-stats <customer-id> --segments date` | See "Stats" below |
| `query <customer-id> "<GAQL>"` | the same | Adds `LIMIT 100` when the query has no LIMIT; raise it with `--limit` |
| `billing <customer-id>` | the same | 50 rows unless `--limit`; was unlimited |
| `change-status <customer-id>` | the same | Last 14 days unless `--start` / `--end`; Google keeps 90 days |

- **Stats are totals for the period.** The old stats commands always gave one row per day. The new ones give one row per
  campaign, ad group, ad or keyword; add `--segments date` for daily rows. `--segments device` alone no longer splits by
  day: write `--segments date,device`.
- **Stats order, limit and dates.** Rows are sorted by cost (the old order was date, or impressions for keywords; use
  `--order-by segments.date`). The default limit is 50, not 1,000. `--start` and `--end` are optional; the default is the
  last 30 days. A `totals` line is added.
- **REMOVED items are hidden** in the lists marked above. `--status ALL` shows everything, `--status REMOVED` only those.
- **Money is in the account currency**, not micros: `cost_micros` 1230000 is now `cost` 1.23, rounded to two decimals.
  Remove any division by 1,000,000.
- **List limits** are 50 rows, not 100.
- **`--json` has a new shape**: one object with `rows` (flat, snake_case columns), `count`, `more` and `total`, not
  Google's `searchStream` array of nested results.
- **API version** is v26, not v23. `GOOGLE_ADS_API_VERSION` overrides it. Campaign dates are now
  `campaign.start_date_time` and `campaign.end_date_time`.
- `GOOGLE_ADS_LOGIN_CUSTOMER_ID` now also overrides the id saved in the credentials file.

## microsoft-ads-cli → microsoft-ads-axi

Every command keeps its name and ids. The ad account id can be left out when a default is saved.

| Old command | New command | Notes |
|---|---|---|
| `auth login` | `auth login` | Same flags, plus `--manual` / `--code` |
| `user` | `user` | |
| `accounts --page-index <n> --page-size <n>` | `accounts --page <n> --limit <n>` | See "Pagination" below |
| `account <account-id>` | the same | |
| `account-hierarchy [customer-id]` | the same | |
| `campaigns <account-id>` | the same | |
| `campaign <account-id> <campaign-id>` | the same | |
| `campaign-budgets <account-id>` | the same | |
| `bid-strategies <account-id>` | the same | |
| `ad-groups <account-id> <campaign-id>` | the same | |
| `ad-group <account-id> <campaign-id> <ad-group-id>` | the same | |
| `ads <account-id> <ad-group-id>` | the same | |
| `ad <account-id> <ad-group-id> <ad-id>` | the same | |
| `keywords <account-id> <ad-group-id>` | the same | |
| `negative-keywords <account-id>` | the same | |
| `negative-keyword-items <account-id> <list-id>` | the same | |
| `audiences <account-id>` | the same | |
| `user-lists <account-id>` | the same | |
| `extensions <account-id>` | the same | |
| `extension-associations <account-id> --ids <ids>` | the same | |
| `conversion-goals <account-id>` | the same | |
| `uet-tags <account-id>` | the same | |
| `labels <account-id>` | the same | |
| `campaign-stats <account-id>` | the same | |
| `ad-group-stats <account-id>` | the same | |
| `ad-stats <account-id>` | the same | |
| `keyword-stats <account-id>` | the same | |
| `report <account-id> --type <XReportRequest> --columns <cols>` | the same, or `report <type> <account-id>` | `report` alone lists the types |
| `report-status <report-id>` | the same | Says whether the download is ready; no longer prints its URL |
| `report-download <report-id>` | the same | |
| `api <service> <path>` | the same | |

- **Pagination.** `--page-index` and `--page-size` became `--page`, which also starts at 0. A page is always 1,000
  accounts, so an old page number points to a different place. `--limit` sets how many rows of the page are shown.
- **Lists and reports show 50 rows** unless you pass `--limit`; the old CLI printed all of them.
- **Stats stay daily** (`--granularity Daily`), unlike Google's. `--start` and `--end` are optional; the default is the
  last seven days. With `--granularity Summary` the `TimePeriod` column is left out.
- **Values are checked before anything is sent**: `--type`, `--status`, `--granularity` and report columns must match
  Microsoft's spelling, including capitals.
- **Failures inside a successful response are now errors**: when Microsoft reports a failed operation, the command
  exits 1.

## gmc-cli → gmc-axi

`gmc-axi` follows the names in Google's Merchant API, so most commands change.

| Old command | New command |
|---|---|
| `gmc auth login` | `gmc-axi auth login` |
| `gmc auth check` | `gmc-axi auth status` (exits 0 even when the check fails: read its output). It ignores `--merchant-id`; to check another account, run `gmc-axi accounts get --merchant-id <id>` |
| `gmc auth init --client-secrets <file>` | none; see "Signing in" below |
| `gmc register-gcp` | `gmc-axi developer-registration register-gcp --yes` |
| `gmc register-gcp --developer-email <email>` | `gmc-axi developer-registration register-gcp --body '{"developerEmail":"<email>"}' --yes` |
| `gmc account get` | `gmc-axi accounts get` |
| `gmc account list` | `gmc-axi accounts list` |
| `gmc account issues [--language en]` | `gmc-axi issues list --language-code en` (the old default was `en`; now none is sent) |
| `gmc account users` | `gmc-axi users list` |
| `gmc account programs` | `gmc-axi programs list` |
| `gmc account shipping` | `gmc-axi shipping-settings get` |
| `gmc account homepage` | `gmc-axi homepage get` |
| `gmc account business-info` | `gmc-axi business-info get` |
| `gmc products list [--limit <n>] [--full]` | `gmc-axi products list [--limit <n>] [--full]` |
| `gmc products get <id>` | `gmc-axi products get <id>` |
| `gmc products status <id>` | `gmc-axi products get <id> --fields productAttributes.title,productStatus` |
| `gmc products disapproved` | `gmc-axi report disapproved` (500 rows unless `--top <n>`) |
| `gmc products issues-summary` | `gmc-axi report issues-summary` |
| `gmc products insert --product <json> --data-source <name>` | `gmc-axi product-inputs insert --body <json> --data-source <name> --yes` |
| `gmc products delete <id> --data-source <name> --yes` | `gmc-axi product-inputs delete <id> --data-source <name> --yes` |
| `gmc report query "<query>"` | `gmc-axi report query "<query>"` |
| `gmc report performance` | `gmc-axi report performance` (`--start` / `--end` now optional: last 30 days) |
| `gmc report zero-clicks` | `gmc-axi report zero-clicks` |
| `gmc report price-competitiveness` | `gmc-axi report price-competitiveness` |
| `gmc report price-insights` | `gmc-axi report price-insights` |
| `gmc report best-sellers` | `gmc-axi report best-sellers` |
| `gmc report demoted` | `gmc-axi report demoted` |
| `gmc report competitors` | `gmc-axi report competitors` |
| `gmc datasources list` | `gmc-axi data-sources list` |
| `gmc datasources get <id>` | `gmc-axi data-sources get <id>` |
| `gmc datasources fetch <id>` | `gmc-axi data-sources fetch <id> --yes` |
| `gmc promotions list` | `gmc-axi promotions list` |
| `gmc promotions get <id>` | `gmc-axi promotions get <id>` |
| `gmc regions` | `gmc-axi regions list` |
| `gmc quotas` | `gmc-axi quotas list` |
| `gmc return-policies` | `gmc-axi online-return-policies list` |
| `gmc raw GET <path>` | `gmc-axi raw GET <path>` |
| `gmc raw POST\|PATCH\|PUT\|DELETE <path>` | `gmc-axi raw POST\|PATCH\|PUT\|DELETE <path> --yes` |

- **Every write needs `--yes`**, not only deletes. `--dry-run` works on writes only, after the command; reports and other
  reads reject it.
- **Signing in.** `auth init` is gone. Take `client_id` and `client_secret` from the downloaded client file and run
  `gmc-axi auth login --client-id <id> --client-secret <secret>`, which saves to `~/.config/gmc-cli/credentials.json`.
  A token file that `auth init` wrote earlier still works through `GMC_OAUTH_TOKEN`.
- **No borrowed OAuth client.** `gmc auth login` could reuse the client saved by `google-ads-cli`. `gmc-axi` reuses only
  its own saved client; otherwise pass both flags.
- **`.env` is narrower.** The file in the working directory is still read and still never replaces a variable that is
  set, but only for `GMC_ACCOUNT_ID`, `GMC_SUBACCOUNT_ID`, `GMC_SERVICE_ACCOUNT_KEY` and `GMC_OAUTH_TOKEN`. The old CLI
  loaded every line, so set variables such as `GOOGLE_APPLICATION_CREDENTIALS` or `HTTPS_PROXY` in the shell instead.
- **Lists stop at 100 items** unless `--limit` is higher. Only `products list` had a limit before.
- **`products list` columns** no longer include the product id or data source: add
  `--fields name,offerId,dataSource`, or use `--full`.
- **Report rows are flat**: `offerId`, not `productPerformanceView.offerId`.
- **Flags that are gone**: `--account` (write `--merchant-id`) and `-v` (retries are always reported on stderr). A `~` in
  `--body @~/file.json` is no longer expanded; use the full path. In the two key-file variables it still is.
