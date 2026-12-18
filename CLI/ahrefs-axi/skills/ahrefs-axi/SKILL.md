---
name: ahrefs-axi
description: >
  Ahrefs SEO data through ahrefs-axi, a read-only CLI over every read endpoint of the Ahrefs API v3.
  Use when the user wants backlinks, referring domains, anchors, Domain Rating, organic keywords, top pages,
  organic competitors, keyword ideas and volumes, SERPs, content gaps, link intersect, rank tracking, site audit
  issues, Brand Radar, GSC or web-analytics data from Ahrefs. Triggers: "Ahrefs", "backlinks", "referring domains",
  "DR", "domain rating", "keyword difficulty", "search volume", "organic competitors", "content gap", "SERP".
---

# ahrefs-axi

`ahrefs-axi` is an [AXI](https://axi.md): run it and read what it prints. Output is TOON, every view ends with
`help[]` lines naming the next commands, and errors say how to fix them. It only reads.

```bash
ahrefs-axi                                   # home: key status, account, the 16 tools
ahrefs-axi site-explorer                     # a tool's endpoints, with plan and cost kind
ahrefs-axi site-explorer refdomains --help   # flags, defaults, every field, plan, unit cost
ahrefs-axi referring-domains ahrefs.com      # short alias for site-explorer refdomains
ahrefs-axi keyword-overview "running shoes" --country gb
```

Not installed: `npm install -g ahrefs-axi`, or from this repository `cd CLI/ahrefs-axi && npm install && npm link`.

## Key

`AHREFS_API_KEY` in the environment (an Ahrefs API v3 key). Never print it. When the home view says the plan has
no API v3 access, only the `public` endpoints work: tell the user instead of retrying.

## Spend units carefully

Ahrefs bills API units per row and per field. Each result shows `units: ~N` (an estimate from Ahrefs' published
costs).

- Defaults are small: `--limit 20` and four or five fields. Ask for more rows only when the task needs them.
- `--fields a,b,c` picks fields; the endpoint's `--help` lists them all with their cost.
- Repeat calls within 24 h come from the local cache (stderr says `(cached)`); `--no-cache` forces a new call.
- Filter on the server with `--where '<json>'` (Ahrefs filter syntax) rather than pulling rows to filter locally.

## Exit codes

0 success, 1 API or config error (the message and `help` say what to do), 2 usage error (a wrong flag or value; no
request was sent).
