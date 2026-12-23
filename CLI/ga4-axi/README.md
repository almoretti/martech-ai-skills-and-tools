# ga4-axi

An [AXI](https://axi.md) for **Google Analytics 4** (Data API and Admin API, v1beta), built for AI agents and usable by
humans. Read-only: it asks for the `analytics.readonly` scope and has no command that writes.

> **Not yet run against a live property.** Requests were checked against Google's discovery documents and API schema, and
> the tests use mocks. Run `ga4-axi smoke <property>` first: it checks every ready-made report against your property.

- **Ready-made reports**: `overview`, `channels`, `source-medium`, `campaigns`, `landing-pages`, `pages`, `events`,
  `key-events`, `devices`, `countries`, each with the property's totals alongside the rows.
- **`compare`**: this period against the one before it, by any dimension whose values recur
  (not `date` and the like), biggest changes first.
- **`report`**: any dimensions, metrics, filters and order. **`realtime`**: the last 30 minutes.
- **Finding fields**: `fields` searches the dimensions and metrics of a property, custom ones included; `check` says
  whether a combination works, and why not; `smoke` checks every ready-made report.
- **Property settings**: `properties`, `streams`, `key-event-settings`, `custom-definitions`, `ads-links`.
- **Data quality**: sampling, thresholding, data lost to the "(other)" row, restricted metrics (Google sends 0 for them)
  and truncated data are shown as `warnings`.
- **AXI output**: TOON on stdout, a live home view, `help[]` next steps, counts, explicit empty states, structured
  errors with exit codes 0 / 1 / 2, usage errors caught before any request. Pages past the API's 250,000-row cap;
  retries on 429 and 5xx.

Left out: funnels (alpha API), pivot reports, audience exports, and all writes.

## Install

```bash
cd CLI/ga4-axi
npm install
npm link            # puts `ga4-axi` on the PATH
```

## Auth

First match wins:

1. `GA4_SERVICE_ACCOUNT_KEY`: path to a service-account JSON key; add the service account's email as a Viewer of the property.
2. `GA4_OAUTH_TOKEN`: path to an authorized-user JSON (`client_id`, `client_secret`, `refresh_token`).
3. `~/.config/ga4-axi/credentials.json`, written by `ga4-axi auth login`.
4. Application Default Credentials (`gcloud auth application-default login --scopes=https://www.googleapis.com/auth/analytics.readonly,https://www.googleapis.com/auth/cloud-platform`).

```bash
ga4-axi auth login --client-id <desktop-app client id> --client-secret <secret>
ga4-axi                 # lists your properties
```

`GA4_CLIENT_ID` and `GA4_CLIENT_SECRET` can stand in for the two flags. No browser on this machine (SSH, a server)? `ga4-axi auth login --manual` prints a link to open on any device;
after signing in, the page fails to load `127.0.0.1` (expected): pass the URL from the address bar to `ga4-axi auth login --code "<url>"`,
repeating both client flags unless the two variables are set: nothing is saved before that step.

Enable the **Google Analytics Data API** and the **Google Analytics Admin API** in the GCP project of the OAuth client or service account.
With gcloud credentials that is their quota project (`gcloud auth application-default set-quota-project <project>`).

## Use

```bash
ga4-axi smoke 123456789
ga4-axi overview 123456789 --days 90
ga4-axi compare 123456789 --by landingPagePlusQueryString --metrics sessions,keyEvents
ga4-axi report 123456789 --dimensions pagePath,deviceCategory --metrics screenPageViews --filter "pagePath begins /blog/" --filter "screenPageViews >= 100"
ga4-axi realtime 123456789 --dimensions country --metrics activeUsers
ga4-axi fields 123456789 landing page
```

`<property>` is the numeric property id or `properties/<id>` (not the `G-` measurement id); `GA4_PROPERTY` sets a
default. Dates default to the 28 days ending yesterday, in the property's time zone.

## Development

```bash
npm test      # mocked API and token: no credentials or network needed
```

See `NOTICE` for credits.
