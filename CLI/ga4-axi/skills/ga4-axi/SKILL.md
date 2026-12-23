---
name: ga4-axi
description: >
  Google Analytics 4 data through ga4-axi (read-only). Use when the user asks about their site's or app's traffic
  and behaviour: users, sessions, channels, source / medium, campaigns, landing pages, page views, events, key events
  (conversions), revenue, devices, countries, changes between periods, who is on the site now, or how a GA4 property
  is set up (streams, key events, custom dimensions, Google Ads links). Triggers: "GA4", "Google Analytics",
  "sessions", "traffic by channel", "conversions by landing page", "why did traffic drop", "realtime users".
---

# ga4-axi

`ga4-axi` is an [AXI](https://axi.md): run it and read what it prints. Output is TOON, most views end with
`help[]` lines naming the next commands, and errors say how to fix them.

```bash
ga4-axi                                       # home: auth and the properties this account sees
ga4-axi smoke 123456789                       # do the ready-made reports work on this property?
ga4-axi overview 123456789                    # totals and daily trend, last 28 days
ga4-axi channels 123456789 --days 90          # also source-medium, campaigns, devices, countries
ga4-axi landing-pages 123456789               # also pages, events, key-events
ga4-axi compare 123456789 --by sessionSourceMedium   # against the 28 days before, biggest changes first
ga4-axi fields 123456789 scroll               # find a dimension or metric by word
ga4-axi check 123456789 --dimensions pagePath --metrics sessions,itemRevenue   # compatible or not, and why
ga4-axi report 123456789 --dimensions country,deviceCategory --metrics sessions,keyEvents --filter "sessions >= 100"
ga4-axi realtime 123456789                    # last 30 minutes
```

Property settings: `properties`, `streams`, `key-event-settings`, `custom-definitions`, `ads-links`.

Not installed: from this repository `cd CLI/ga4-axi && npm install && npm link`.

## Reading the numbers

- `warnings` lists sampling, thresholding, data lost to the "(other)" row, restricted metrics (their 0 is not a real
  zero) and truncated data. Repeat them to the user with the figures.
- `totals` is the property total from Google. Don't add up `activeUsers` or `totalUsers` over rows: one person can
  be in several rows.
- Rates are fractions: `engagementRate` 0.62 is 62%. Durations are seconds.
- The default range is the 28 days ending yesterday, in the property's time zone. Google can still revise the last
  day or two.
- "Key events" are what GA4 used to call conversions.
- In `compare`, `null` means there was no data in one period, so the rate or average is unknown; or,
  with a warning that a period was cut off, that the value was not among the rows read, so its figure is unknown, not 0.
  `--by` takes no `date`-like dimension (their values never recur): use `nthDay` or `dayOfWeekName`.

## Filters

`--filter` is repeatable and every one must match. Put `!` in front of an operator to negate it.

- Dimensions: `"<dimension> equals|contains|begins|ends|regex|in <text>"`, case ignored: `"deviceCategory in mobile,tablet"`.
- Metrics: `"<metric> =|<|<=|>|>= <number>"`; the metric must be one of the report's own: `"sessions >= 100"`.
- `date` values are written `YYYYMMDD` in filters and rows.

## Auth

First match: `GA4_SERVICE_ACCOUNT_KEY` (the service account must be a Viewer of the property), `GA4_OAUTH_TOKEN`, the
file `ga4-axi auth login` saves, Application Default Credentials. `auth login` needs a person at a browser, so the user
runs it (`--manual`, then `--code` with the same client flags, when this machine has none). `GA4_PROPERTY` sets a default property: the numeric
id, not the `G-` measurement id.

## Exit codes

0 success, 1 API or auth error (or a failed report in `smoke`), 2 usage error (nothing was sent).
