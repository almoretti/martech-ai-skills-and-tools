# gsec-axi

An [AXI](https://axi.md) for the **Google Search Console API**, built for AI agents and usable by humans.

- **Performance**: `query` (any dimensions and filters), `top-queries`, `top-pages`, `countries`, `devices`, `dates`,
  `appearance`, `page-queries <page>`, `query-pages <query>`, each with Google's property totals alongside the rows.
- **Insights, worked out for you**: `compare` (this period against the previous one, biggest click changes),
  `opportunities` (striking distance: positions 5-20 with real impressions), `low-ctr` (CTR under half the site's
  own median at that position), `cannibalization` (queries split across your pages).
- **URL Inspection**: `inspect <site> <url>…` gives the index verdict, coverage, last crawl, canonicals, robots,
  mobile and rich-result status.
- **Sites and sitemaps**: `sites`, `sitemaps`; writes (`submit-sitemap`, `delete-sitemap`, `add-site`) need `--yes`.
- **AXI output**: TOON on stdout, a live home view, `help[]` next steps, counts, explicit empty states, structured
  errors with exit codes 0 / 1 / 2, usage errors caught before any request. Pages past the API's 25,000-row cap.

## Install

```bash
cd CLI/gsec-axi
npm install
npm link            # puts `gsec-axi` on the PATH
```

This tool was called `gsc-axi` until version 0.2.0; npm has an unrelated package under that name. Coming from the old name:
run `npm uninstall -g gsc-axi`, then the steps above. Your login carries over: the saved file and the `GSC_*` variables
keep their names.

## Auth

First match wins:

1. `GSC_SERVICE_ACCOUNT_KEY`: path to a service-account JSON key; add the service account's email as a user of the property.
2. `GSC_OAUTH_TOKEN`: path to an authorized-user JSON (`client_id`, `client_secret`, `refresh_token`).
3. `~/.config/gsc-axi/credentials.json`, written by `gsec-axi auth login` (read-only scope; `--write` for sitemaps and sites).
4. Application Default Credentials (`gcloud auth application-default login --scopes=https://www.googleapis.com/auth/webmasters.readonly`).

```bash
gsec-axi auth login --client-id <desktop-app client id> --client-secret <secret>
gsec-axi                 # lists your properties
```

`GSC_CLIENT_ID` and `GSC_CLIENT_SECRET` can stand in for the two flags. No browser on this machine (SSH, a server)? `gsec-axi auth login --manual` prints a link to open on any device;
after signing in, the page fails to load `127.0.0.1` (expected): pass the URL from the address bar to `gsec-axi auth login --code "<url>"`.

Enable the **Google Search Console API** in the GCP project of the OAuth client or service account.

## Use

```bash
gsec-axi top-queries example.com --days 90
gsec-axi compare sc-domain:example.com --by page
gsec-axi opportunities example.com --positions 4-15 --min-impressions 200
gsec-axi query example.com --dimensions date,device --filter "page contains /blog/"
gsec-axi inspect example.com https://example.com/a https://example.com/b
gsec-axi submit-sitemap example.com https://example.com/sitemap.xml --dry-run
```

`<site>` is `sc-domain:example.com`, a URL prefix (`https://example.com/`), or a bare domain matched to one of the
account's properties; `GSC_SITE` sets a default. Dates default to the 28 days ending 3 days ago (final data).

### JSON for scripts

`--json` on the performance commands (`query`, `top-queries`, `top-pages`, `countries`, `devices`, `dates`,
`appearance`, `page-queries`, `query-pages`) prints one JSON document instead of TOON:

```bash
gsec-axi top-queries example.com --limit 1000 --json
# { "site": …, "range": …, "totals": {…}, "count": 1000, "more": true, "rows": [ { "query": …, "clicks": … } ] }
```

`rows` is always an array (empty when nothing matched, with the reason in `message`), `count` is its length and `more`
is true when rows exist beyond `--limit`. Errors are `{ "error", "code", "help" }` with the same exit codes.
`google-ads-axi --json` has the same shape.

## Development

```bash
npm test      # mocked API and token: no credentials or network needed
```

See `NOTICE` for credits.
