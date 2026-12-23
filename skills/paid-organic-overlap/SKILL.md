---
name: paid-organic-overlap
description: >-
  Find where a site buys Google Ads clicks on searches it already ranks for: joins Google Ads
  search terms with Search Console queries over the same dates and groups them by organic
  position, with cost, conversions and clicks. Use WHENEVER the user asks about paid and organic
  overlap, "are we paying for clicks we'd get anyway", "should we bid on our brand", SEO vs PPC
  cannibalization, which keywords to test turning ads down on, or which organic queries have no
  ads. Needs the google-ads-axi and gsc-axi CLIs, both signed in.
---

# Paid and organic overlap

Join what a site buys in Google Ads with what it already ranks for in Google Search, and report where the two overlap.

## Requirements

This skill needs two CLIs from this repository, **both installed and both signed in**, and Node 20 or later:

| CLI | Signed in to |
|---|---|
| `google-ads-axi` | a Google login (and developer token) that can read the Ads account |
| `gsc-axi` | a Google login that can read the site's Search Console property |

```bash
git clone https://github.com/almoretti/martech-ai-skills-and-tools
cd martech-ai-skills-and-tools/CLI/google-ads-axi && npm install && npm link
cd ../gsc-axi && npm install && npm link
```

> **Do not run `npm install -g gsc-axi` or `npx gsc-axi`.** The npm package named `gsc-axi` is an unrelated project with
> the same command name. If it is installed, run `npm uninstall -g gsc-axi`, then the steps above. To update either CLI,
> `git pull` in the clone, then `npm install` in the CLI's folder. Their `update` command only prints these steps; if a
> CLI's `--help` lists `update` under `built-in`, that copy is older and its `update` asks npm: `git pull` instead.

Signing in is the user's step, because it opens a browser: `google-ads-axi auth login --help` and
`gsc-axi auth login --help`, or the README in each CLI's folder. Never print credentials.

The script checks that both CLIs are present and are the right ones before it reads any data. If it stops, show the
user its steps; don't work around it with another tool.

## Inputs to confirm

1. **Google Ads customer id** (`google-ads-axi customers --details` lists them) and **Search Console property**
   (`gsc-axi sites`). They must be the same business: the property should be the site the ads lead to.
2. **Countries the campaigns target.** If it is one country, pass `--country` (ISO-3, e.g. `gbr`). If it is several but not all, say
   in the report that positions are not like for like.
3. **Brand names** (optional): a regular expression for `--brand`. Report the two sums it adds to
   each group separately, because brand and non-brand queries behave differently. Ask for it; don't guess the brand's spellings.

## Run it

```bash
node scripts/overlap.mjs --customer 1234567890 --site sc-domain:example.com --country gbr --brand "acme|ac me"
node scripts/overlap.mjs --help        # dates, row limit, rows shown per group
```

Both sides get the same start and end date. The default is the 28 days ending 3 days ago, because Search Console's
data is about 3 days behind. It prints one JSON document:

- `warnings`: read these first. If a side was cut off, run again with a higher `--limit` (default 10000 rows per side)
  or carry the warning into the report.
- `groups`: each has its `meaning` (what the group is and what to suggest for it), its sums over all its queries, with
  `--brand` the same sums as `brand` and `non_brand`, and `rows` with the first 25 (`--top` for more), highest cost first.
  A `null` means that side did not show the query. Terms whose ads showed without a click are included, at no cost.
  Figures are rounded only for printing: sums can differ from the rows added up, and a position just past 3 prints as 3.
- `limits`: what the data cannot show.

Search terms are summed over ad groups and match types. Queries are joined after ignoring case, extra spaces and curly
apostrophes; plurals, typos and word order stay separate.

## Write the report

Follow each group's `meaning` for what to suggest. Lead with the cost in `paid_with_organic_top_3`, then the few
queries worth testing, with cost, conversions, paid and organic clicks, and position for each. Name the currency
(`google-ads-axi customer <id>`).

- Say **test**, never "cut", "stop" or "wasted". Describe the test: which queries, how long, what stays as a control, and
  that success means total clicks and conversions (paid plus organic) hold up.
- Say **not seen**, never "none" or "not ranking".
- Carry every entry of `limits` into the report, above all that overlap does not prove **incrementality**.
- A position on few impressions is weak evidence: show `organic_impressions` next to it.
