# gtm-axi

An [AXI](https://axi.md) for **Google Tag Manager** (API v2), built for AI agents and usable by humans.
Read-only: it asks for the `tagmanager.readonly` scope and sends only GET requests.

> **Not yet run against a live container.** Request paths were checked against Google's discovery document, and the tests
> use mocks and a made-up export. Compare the first results with Tag Manager.

- **Finding a container**: `accounts`, `containers <account>`.
- **Reading one**: `overview`, `tags`, `triggers`, `variables`, `versions`, and `tag <id or name>` for one tag with its
  triggers, exceptions, setup and teardown tags, consent and variables, all by name.
- **Comparing and checking** (experimental): `diff` lists what changed between two versions, `audit` what is worth checking in
  a web container.
- **The live version** is read by default; `--version <number>` reads another.
- **`--file <export.json>`** reads a Tag Manager export (Admin, Export Container): no sign-in and no request.
- **`--json`** on every read command prints one JSON document instead of TOON.
- **Secrets are hidden**, see below.
- **Quota**: Google allows 25 requests per 100 seconds and 10,000 a day for a whole Cloud project. Requests of one
  run go out 4 seconds apart, so most commands take a few seconds. Runs know nothing of each other: run commands one after
  another and expect retries (`retry 1: HTTP 403 (quota), waiting 8s`) when several follow closely. Google reports a used-up quota as a 403, like a refusal: this tool retries the
  first (`QUOTA_EXCEEDED` when it gives up, after two minutes) and not the second (`HTTP_403`).

Left out: zones, folders, destinations, user permissions, and all writes. The clients and transformations of a server container
are only counted.

## Install

```bash
cd CLI/gtm-axi
npm install
npm link            # puts `gtm-axi` on the PATH
```

## Auth

Not needed with `--file`. Otherwise the first match wins:

1. `GTM_SERVICE_ACCOUNT_KEY`: path to a service-account JSON key; give the service account's email Read access in Tag Manager
   (Admin, User Management).
2. `GTM_OAUTH_TOKEN`: path to an authorized-user JSON (`client_id`, `client_secret`, `refresh_token`).
3. `~/.config/gtm-axi/credentials.json`, written by `gtm-axi auth login`.
4. Application Default Credentials (`gcloud auth application-default login --scopes=https://www.googleapis.com/auth/tagmanager.readonly,https://www.googleapis.com/auth/cloud-platform`).

```bash
gtm-axi auth login --client-id <desktop-app client id> --client-secret <secret>
gtm-axi                 # lists your accounts
```

`GTM_CLIENT_ID` and `GTM_CLIENT_SECRET` can stand in for the two flags. No browser on this machine (SSH, a server)?
`gtm-axi auth login --manual` prints a link to open on any device; after signing in, the page fails to load `127.0.0.1`
(expected): pass the URL from the address bar to `gtm-axi auth login --code "<url>"`, repeating both client flags unless the
two variables are set: nothing is saved before that step.

Enable the **Tag Manager API** in the GCP project of the OAuth client or service account. With gcloud credentials that is their
quota project (`gcloud auth application-default set-quota-project <project>`).

## Use

```bash
gtm-axi containers 6000000001
gtm-axi overview GTM-XXXX
gtm-axi tag GTM-XXXX "GA4 - purchase"
gtm-axi tags GTM-XXXX --version 12
gtm-axi variables --file export.json --json
```

The container is `GTM-XXXX` or `accounts/<id>/containers/<id>` (saves one request); `GTM_CONTAINER` sets a default.

### What changed: `diff`

```bash
gtm-axi diff GTM-XXXX                                       # the live version against the one saved before it
gtm-axi diff GTM-XXXX 5 7                                   # two versions; the second is the live one when left out
gtm-axi diff --file before.json --to-file after.json        # two exports of one container
```

Added, removed and changed entities, matched by id, with each changed field before and after (parameters as
`parameter.<key>`). The version saved before the live one may never have been published. Left out as no change: fingerprints,
paths and links, the order of ids, conditions and parameters, and empty fields. A secret that changed is listed with both values
hidden; code is listed as changed and shown with `--full`.

### Things to check: `audit`

`gtm-axi audit GTM-XXXX`, also with `--version` or `--file`, for web containers. Each row is something to look at, and may be
intended:

- tags that are paused, whose schedule has ended, or that nothing fires (no trigger, and not the setup or teardown tag of another);
- triggers and variables nothing refers to, and references to triggers, tags and variables that are not in the version;
- tags, triggers or variables with exactly the same settings under two names (paused tags are not compared);
- Universal Analytics tags;
- as `information`, Google tags that take the same id.

`consent_not_set` counts the tags without additional consent checks. What the version cannot prove is not listed: a tag whose
gallery template is not found, `{{…}}` inside template code or in code written for another template language. Built-in variables
that are switched on and unused are not listed either. An export can hold a selection only, and then things may be missing
from the file alone.

### JSON for scripts

`{ "container": …, "version": …, "count": 12, "more": false, "rows": [ … ] }`: `rows` is always an array (one item for `tag`,
empty when there is nothing, with the reason in `message`), `count` is its length and `more` is true when rows exist beyond
`--limit`. Errors are `{ "error", "code", "help" }` with the same exit codes. `gsec-axi --json` has the same shape.

## Secrets

Containers often hold API secrets and tokens. Every output, errors included, passes one step that replaces them with
`[REDACTED by gtm-axi]`. It recognises them:

- by key (`api_secret`, `accessToken`), at any depth of lists and maps;
- by the name beside them (`name: X-Api-Key`, `value: …`), also in rows without keys and in JSON held in a text;
- by the name of the tag, trigger or variable (a constant called "MP API secret");
- by their form (Google, Meta, Stripe, AWS, GitHub, Slack and other keys, JWTs, private keys, Slack webhooks, passwords and keys in URLs).

A value found by the first two ways is also hidden wherever else it turns up. An environment's `authorizationCode` is always hidden. Custom HTML, custom JavaScript and template code are left out unless
`--full`. **This cannot catch everything**: a secret with an ordinary name and no known form is shown, so look before sharing
output, above all with `--full`.

## Development

```bash
npm test      # mocked API and token: no credentials or network needed
```

`src/`: `http.js` and `auth.js` (requests, sign-in), `source.js` (live, version or file), `container.js` (a version and its
references), `compare.js` (what differs between two entities), `audit.js` (the checks), `commands.js` (raw data in, raw view out), `redact.js` and `output.js` (the only way out).
`test/fixtures/web-container-export.json` is a made-up web container.

See `NOTICE` for credits.
