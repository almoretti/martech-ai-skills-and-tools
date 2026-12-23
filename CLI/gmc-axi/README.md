# gmc-axi

An [AXI](https://axi.md) for the **Google Merchant API v1**, built for AI agents and usable by humans. It succeeds
`gmc-cli` (Python), keeping its auth sources, credential file and live-verified report queries
([what changed](../../docs/migrating-to-axi.md)).

- **Every method**: 130 methods (59 read, 71 write) across 44 resources and all 13 Merchant sub-APIs (accounts,
  products, data sources, reports, promotions, inventories, issue resolution, local feeds partnership,
  notifications, conversions, quota, …), generated from Google's discovery documents.
- **Report shortcuts**: `performance`, `zero-clicks`, `price-competitiveness`, `price-insights`, `best-sellers`,
  `demoted`, `disapproved`, `competitors`, `issues-summary`, plus `report query "<query>"`.
- **AXI output**: TOON on stdout, a live home view, `help[]` next steps, counts, explicit empty states, small default
  columns (`--fields a,b.c`, `--full`), structured errors with exit codes 0 / 1 / 2.
- **Guarded writes**: every write needs `--yes`; `--dry-run` prints the exact request. Retries 429/5xx with backoff.

## Install

```bash
cd CLI/gmc-axi
npm install
npm link            # puts `gmc-axi` on the PATH
```

## Auth

First match wins:

1. `GMC_SERVICE_ACCOUNT_KEY`: path to a service-account JSON key (add the service account as a Merchant Center user).
2. `GMC_OAUTH_TOKEN`: path to an authorized-user JSON (`client_id`, `client_secret`, `refresh_token`).
3. `~/.config/gmc-cli/credentials.json`, written by `gmc-axi auth login` (the file gmc-cli used).
4. Application Default Credentials (`gcloud auth application-default login --scopes=https://www.googleapis.com/auth/content`).

```bash
gmc-axi auth login --client-id <desktop-app client id> --client-secret <secret> --merchant-id 1234567890
gmc-axi developer-registration register-gcp --yes   # once per GCP project
gmc-axi                                             # checks access
```

No browser on this machine (SSH, a server, a remote session)? Add `--manual` to print a sign-in link to open on any
device; after signing in, the page fails to load `127.0.0.1` (expected). Run the same command with
`--code "<the URL from the address bar>"` instead of `--manual` to finish.

The merchant ID comes from `--merchant-id`, `GMC_SUBACCOUNT_ID`, `GMC_ACCOUNT_ID` or the saved login.

A `.env` file in the working directory may set `GMC_ACCOUNT_ID`, `GMC_SUBACCOUNT_ID`, `GMC_SERVICE_ACCOUNT_KEY` and
`GMC_OAUTH_TOKEN`; every other line is ignored, and a variable that is already set wins over the same name in the file.
The names taken from the file are printed to stderr, never their values.
A leading `~` in the two key paths is your home directory.

## Use

```bash
gmc-axi report issues-summary
gmc-axi report performance --start 2026-06-01 --end 2026-06-30 --order-by conversions
gmc-axi products list --fields offerId,productAttributes.title,productAttributes.availability
gmc-axi products get en~GB~SKU123 --full
gmc-axi aggregate-product-statuses list
gmc-axi issueresolution renderproductissues en~GB~SKU123
gmc-axi data-sources fetch 42 --dry-run
gmc-axi raw GET accounts/v1/accounts/1234567890/issues
```

Command shape: `gmc-axi <resource> <method> [ids…] [--flag value]…`. Ids fill the resource name after the account
(`products get <product>`, `local-inventories list <product>`); a full resource name (`accounts/1/products/x`) also
works. Query parameters are flags in kebab case (`languageCode` → `--language-code`).

## Development

```bash
npm test               # mocked API and token: no credentials or network needed
npm run build:spec     # regenerate src/methods.json from Google's discovery documents
```

See `NOTICE` for credits.
