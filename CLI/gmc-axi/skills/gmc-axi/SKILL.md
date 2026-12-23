---
name: gmc-axi
description: >
  Google Merchant Center through gmc-axi, a CLI over every Merchant API v1 method. Use when the user asks about
  their Shopping product feed: disapproved or limited products and why, product issues, feeds/data sources,
  performance (clicks, impressions, conversions by product), price competitiveness and price insights, best
  sellers, Shopping competitors, promotions, local inventory, account issues, shipping or return settings.
  Triggers: "Merchant Center", "GMC", "Google Shopping", "product feed", "disapproved products", "feed errors",
  "price benchmark", "best sellers".
---

# gmc-axi

`gmc-axi` is an [AXI](https://axi.md): run it and read what it prints. Output is TOON, every view ends with
`help[]` lines naming the next commands, and errors say how to fix them.

```bash
gmc-axi                                    # home: auth, merchant ID, account, resources
gmc-axi report issues-summary              # what is wrong with the feed, counted
gmc-axi report disapproved                 # each disapproved product with its issues
gmc-axi report performance --start 2026-06-01 --end 2026-06-30
gmc-axi products list --limit 50
gmc-axi products get <product-id>          # e.g. en~GB~SKU123
gmc-axi <resource>                         # a resource's methods; `<resource> <method> --help` for ids and flags
gmc-axi report query "SELECT offer_id, clicks FROM product_performance_view WHERE date DURING LAST_7_DAYS"
```

Not installed: from this repository `cd CLI/gmc-axi && npm install && npm link`.

## Account and auth

The account in every path comes from `--merchant-id`, `GMC_SUBACCOUNT_ID`, `GMC_ACCOUNT_ID` or the saved login.
Auth, first match: `GMC_SERVICE_ACCOUNT_KEY` (service-account JSON), `GMC_OAUTH_TOKEN`, the file
`gmc-axi auth login` saves (`~/.config/gmc-cli/credentials.json`, the file gmc-cli used), Application Default
Credentials. A `.env` in the working directory may set the four `GMC_*` variables named here.
When the home view shows an auth error, give the user its fix; `auth login` opens a browser, so the user runs it.

A new GCP project must be registered once with the merchant account: `gmc-axi developer-registration register-gcp --yes`
(an error saying so names this command).

## Writes

Reads run freely. Every write (insert, patch, delete, fetch, claim, …) refuses to run without `--yes`; run it first
with `--dry-run`, show the user the exact request, and send it only when the user asked for that change.

## Exit codes

0 success, 1 API, auth or config error, 2 usage error (nothing was sent).
