# gtm-axi

An [AXI](https://axi.md) for **Google Tag Manager** (API v2), built for AI agents and usable by humans.
It reads containers and, only with `--yes`, edits drafts (workspaces), saves them as versions and points environments at a
version. No command publishes to Live. The sign-in is read-only unless you ask for `auth login --write` or `--staging`.

> **Not yet run against a live container.** Request paths were checked against Google's discovery document, and the tests
> use mocks and a made-up export. Compare the first results with Tag Manager.

- **Finding a container**: `accounts`, `containers <account>`.
- **Reading one**: `overview`, `tags`, `triggers`, `variables`, `versions`, and `tag <id or name>` for one tag with its
  triggers, exceptions, setup and teardown tags, consent and variables, all by name.
- **Comparing and checking** (experimental): `diff` lists what changed between two versions, `audit` what is worth checking in
  a web container.
- **Editing a draft**: tags, triggers, variables, built-in variables and workspaces, see [below](#editing-a-draft).
- **Testing a draft without publishing it**: versions, environments and a preview link, see [below](#testing-a-draft-versions-and-environments).
- **Testing which tags fire** on a page (experimental): `test`, in a hidden browser that holds back hits, see [below](#which-tags-fire-test).
- **The live version** is read by default; `--version <number>` reads another.
- **`--file <export.json>`** reads a Tag Manager export (Admin, Export Container): no sign-in and no request.
- **`--json`** on every read command prints one JSON document instead of TOON.
- **Secrets are hidden**, see below.
- **Quota**: Google allows 25 requests per 100 seconds and 10,000 a day for a whole Cloud project. Requests of one
  run go out 4 seconds apart, so most commands take a few seconds. Runs know nothing of each other: run commands one after
  another and expect retries (`retry 1: HTTP 403 (quota), waiting 8s`) when several follow closely. Google reports a used-up quota as a 403, like a refusal: this tool retries the
  first (`QUOTA_EXCEEDED` when it gives up, after two minutes) and not the second (`HTTP_403`).

Left out: zones, folders, destinations, user permissions, templates (but the test helper's own), publishing to Live and going back to an earlier version, setting the latest version, quick previews, new environment codes, deleting environments, bulk updates, and resolving
conflicts (the draft's Tag Manager link is given instead). The clients and transformations of a server container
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
   (Admin, User Management), or Edit access to change drafts.
2. `GTM_OAUTH_TOKEN`: path to an authorized-user JSON (`client_id`, `client_secret`, `refresh_token`).
3. `~/.config/gtm-axi/credentials.json`, written by `gtm-axi auth login`.
4. Application Default Credentials (`gcloud auth application-default login --scopes=https://www.googleapis.com/auth/tagmanager.readonly,https://www.googleapis.com/auth/cloud-platform`).

```bash
gtm-axi auth login --client-id <desktop-app client id> --client-secret <secret>
gtm-axi                 # lists your accounts
```

`GTM_CLIENT_ID` and `GTM_CLIENT_SECRET` can stand in for the two flags. No browser on this machine (SSH, a server)?
`gtm-axi auth login --manual` prints a link to open on any device; after signing in, the page fails to load `127.0.0.1`
(expected): pass the whole URL from the address bar to `gtm-axi auth login --code "<url>"`, repeating both client flags unless the
two variables are set: they are not saved before that step. Do so on the machine where `--manual` ran, within 15 minutes: it keeps a one-time
state and PKCE verifier in `pending-login.json` in the config folder (mode 0600), taken away when used. An address of another sign-in is ignored.

`auth login --write` also asks for `tagmanager.edit.containers`, which edits drafts and environments. `auth login --staging` asks for
that and `tagmanager.edit.containerversions`, which saves versions; `auth status` then shows `access: staging`. Neither can publish
to Live: the publish scope is never asked for. A saved read-only login
is refused before any request of a write; a service account's rights are known only to Google, which answers 403 when they do
not suffice. For gcloud credentials, add these scopes to `--scopes`.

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

### Editing a draft

```bash
gtm-axi workspaces GTM-XXXX
gtm-axi workspace create GTM-XXXX --name "Checkout" --dry-run              # then --yes --fingerprint <value>
gtm-axi tag update GTM-XXXX "GA4 - purchase" --workspace "Checkout" --param eventName=order --dry-run
gtm-axi tag update GTM-XXXX "GA4 - purchase" --workspace "Checkout" --param eventName=order --yes --fingerprint 0123456789abcdef
gtm-axi status GTM-XXXX --workspace "Checkout"              # the whole draft; publish it in Tag Manager
```

- `tag`, `trigger` and `variable` take `create`, `update`, `delete` and `revert`; `tag` also `pause` and `unpause`.
  `workspace` takes `create`, `rename` and `sync`; `builtins` lists the built-in variables, `builtins enable` adds some.
- **Every write needs `--yes`**, and an explicit `--workspace` (exact name or id). Look first with `--dry-run`: it shows
  the item before and after and prints a **fingerprint** of the item and of the requested change, which the write must be given as
  `--fingerprint`. When the item changed since, or the command asks for anything else than the dry-run did, it is refused with `CHANGED_SINCE`;
  creating takes one too. `--force`, `--confirm` and `--full` are not covered. That of a delete, or of undoing an added item, also covers which items refer to it, so
  `--force` breaks only those that were shown; that of a sync covers the newest saved version, which the dry-run names, and every changed item of the draft. Google itself checks the item on update, rename and
  revert; before a delete or a sync this tool compares it, so a change within the last seconds is not seen.
- **`NOT_SAVED`**, exit 1: Google stored something else than asked; the error lists the fields. For a new item that is any field you named, defaults such as `"paused": false` too, but not what Google adds by itself. The write was done, so look at `status`.
- **Update** merges onto the item as Google holds it, hidden secrets included. `--param key=value` sets one parameter and keeps
  its type (a new one is text); `--body` takes JSON or `@file.json` in the API's form: fields replace those of the item, `parameter` entries do so by
  key. It cannot remove a parameter. A value holding `[REDACTED by gtm-axi]` or the text shown for left-out code is refused.
- **Delete** lists what refers to the item and needs `--force` when something does; so does reverting an item added in the draft.
- **Revert** puts back the version the draft was last synced with, which Google does not name. The dry-run shows the newest saved version instead, so
  when others saved one since, run `workspace sync` first; else the result may differ, and the command then ends in `NOT_SAVED`.
- **Renaming** a variable or tag does not change the `{{name}}` or the setup tag elsewhere that refers to it, as far as is known.
- **No write is repeated** after a lost connection or a server error: `OUTCOME_UNKNOWN` means it may have been done, so look at
  `status` first. Quota refusals are waited out, except for a delete, a sync and `version create`: run the dry-run again after those.
- `flagged` in a dry-run and in `status` names custom HTML, custom JavaScript (in `status` also new or changed template code), hosts the item did not mention before ("new script
  host"), triggers that fire on all pages and changed consent settings. Nothing flagged does not mean harmless: a trigger
  whose condition is always true, an address put together in code, or a host name without `https:` or `//` before it, is not recognised.
- `status` compares the draft with the newest saved version. Google does not tell which version the draft started from, so in a
  draft that is not synced, other people's changes show as well.
- Deleting a workspace is refused, with its Tag Manager link.

### Testing a draft: versions and environments

```bash
gtm-axi version create GTM-XXXX --workspace "Checkout" --name "Checkout events" --dry-run
gtm-axi version create GTM-XXXX --workspace "Checkout" --name "Checkout events" --yes --fingerprint 0123456789abcdef
gtm-axi environments GTM-XXXX
gtm-axi environment create GTM-XXXX --name "Staging" --url https://staging.example.com/ --dry-run   # then --yes --fingerprint <value>
gtm-axi environment point GTM-XXXX "Staging" --version 12 --dry-run
gtm-axi environment point GTM-XXXX "Staging" --version 12 --yes --fingerprint 0123456789abcdef --confirm "Staging"
gtm-axi preview-link GTM-XXXX "Staging" --url https://staging.example.com/cart
```

- **`version create`** saves a draft as a version. **Google deletes the workspace** when it does and makes a new one, which is
  printed with the version. The dry-run shows the whole draft, what is `flagged` and its conflicts. Its fingerprint covers
  every changed item of the draft, its conflicts, the newest saved version and the new name, all read again just before saving: when
  one of them changed since, nothing is saved. Google does not check it, so a
  change within the last seconds is not seen. A compiler or sync error, or a reply without the version or the new workspace, exits 1.
  Live stays as it is; the Latest environment shows the new version at once.
- **`environment point` is publishing to that environment**: every site that carries its snippet gets the version at once,
  visitors included. It needs `--yes`, the fingerprint of the dry-run and `--confirm` with the environment's exact name, and
  reads the result back.
- `environment show`, `create` and `update` (name, description, default page). An update keeps the version, and stops when that is
  no longer the one it showed. One that shows a draft instead of a version cannot be updated here, as it would lose it.
- Only environments of type `user` are changed. Changing Live or Latest, and deleting any, is refused with the Tag Manager link.
- **`preview-link`** prints a link that opens the page in Tag Assistant with the environment's version. **It is a secret**: whoever has it
  can see that environment. **Testing sends real data**: tags fire, and hits, conversions and orders count. Google does not document
  the form of the link, so it is best effort.

### Which tags fire: `test`

**Experimental**: not yet compared with Tag Assistant on a real container.

```bash
gtm-axi test-helper add GTM-XXXX --workspace "Checkout" --dry-run      # then --yes --fingerprint <value>
gtm-axi version create GTM-XXXX --workspace "Checkout" --name "Checkout events" --dry-run    # and point an environment at it, as above
gtm-axi test GTM-XXXX https://staging.example.com/ --environment "Staging"
gtm-axi test-helper remove GTM-XXXX --workspace "Checkout" --dry-run   # then --yes --fingerprint <value>
```

`test` opens the page in a hidden browser and gives it the environment's version in place of its own `gtm.js`. It lists the tags that
fired per event with status and time, the tags not seen, the data layer, the consent state, and what vendors would have
been sent. The page may be on a private address, such as `localhost`, only when that is the address you give: its name is looked up once at
the start, and only that scheme, host and port at those addresses may be private.

- **Playwright is optional**, and only `test` needs it: `npm install playwright && npx playwright install --with-deps chromium` in a folder
  outside this repository, then run `test` there or set `PLAYWRIGHT_DIR` to it.
- **The test helper** is a custom template, a trigger on every event and one tag, all called `gtm-axi test helper`. The tag asks Tag Manager
  which tags fired and tells a function that only the test's browser has; for visitors it does nothing. While it is in a draft, `status` and `version create` warn, and
  the version's name says so. Take it out before the version meant for Live. When `add` or `remove` breaks off, it names what was done; repeat it
  to finish. The fingerprint of `add` covers what it writes and the parts it finds there already; code or permissions stored otherwise are `NOT_SAVED`. `remove` deletes only parts with this name and this tool's mark in their notes, and nothing when something else uses them.
- **Only what is listed loads, and no option changes that**: the page itself, scripts, stylesheets, fonts, and pictures of the page's own
  host without a query. Everything else is answered here with a stub, on the page's own host too: fetches, frames, media, other pictures,
  WebSockets, every POST. So are the usual tracker addresses on any host (`matomo.php`, `/b/ss/`, `/g/collect`), whatever they look like.
- **So the page may be incomplete**: the result says how many of the page's own requests were held back. A tag that waits for one of them
  does not fire here, so **not seen is not proof**.
- **What can still get out** is only a hit disguised as a script, stylesheet or font. Vendors' own scripts load, as the hits come from them,
  so a vendor can see that its script was asked for. The page's own server sees the page and its pictures being asked for, and any page of
  that site the page goes on to.
- Of the page's request headers only `accept`, `accept-language`, `user-agent` and the page's address as `referer` go out, and its cookies to its own host.
- **A page that goes on to another site** is stopped where it is, and the result says so. Only a redirect by the server of the address you
  gave is followed. The same site is the page's host, with or without `www.`, and the hosts below it. A parent domain is another site, as `github.io` is for
  `alice.github.io`, and so is a host beside it. A page with a password prompt cannot be opened.
- **The browser runs in its sandbox** and gets none of your environment but where its libraries, fonts and temporary files are. Where the
  sandbox cannot start, such as in many containers, as root, or on Ubuntu 23.10 and later without an AppArmor profile, `test` stops with `NO_SANDBOX`.
  `GTM_AXI_NO_SANDBOX=1` turns the sandbox off, for containers and CI jobs that hold nothing else.
- **`not tested`, exit 1**, unless the page loaded exactly one copy of the container and the helper reported. Only `www.googletagmanager.com/gtm.js` is swapped for the preview: a page that asks Google for the
  container at any other address (`googletagmanager.com` without `www.`, `/gtag/js`, `/gtag/destination`) is not tested. A renamed or proxied `gtm.js` is not recognised.
- **Not seen is not broken**: nothing is clicked, filled in or bought, and no consent is given.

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

Commands that list things give `{ "container": …, "version": …, "count": 12, "more": false, "rows": [ … ] }`: `rows` is always an array (one item for `tag`,
empty when there is nothing, with the reason in `message`), `count` is its length and `more` is true when rows exist beyond
`--limit`. The others (`environment show`, `auth status`, `preview-link` and every write) give an object with fields of their
own. Errors are `{ "error", "code", "help" }` with the same exit codes. `gsec-axi --json` lists in the same shape.

## Secrets

Containers often hold API secrets and tokens. Every output, errors included, passes one step that replaces them with
`[REDACTED by gtm-axi]`. It recognises them:

- by key (`api_secret`, `accessToken`), at any depth of lists and maps;
- by the name beside them (`name: X-Api-Key`, `value: …`), also in rows without keys and in JSON held in a text;
- by the name of the tag, trigger or variable (a constant called "MP API secret");
- by their form (Google, Meta, Stripe, AWS, GitHub, Slack and other keys, JWTs, private keys, Slack webhooks, passwords and keys in URLs).

A value found by the first two ways is also hidden wherever else it turns up. An environment's `authorizationCode` is always hidden, except in the link `preview-link` prints. Custom HTML, custom JavaScript and template code are left out unless
`--full`. **This cannot catch everything**: a secret with an ordinary name and no known form is shown, so look before sharing
output, above all with `--full`.

## Development

```bash
npm test      # mocked API and token: no credentials or network needed; the browser test is skipped without Playwright
PLAYWRIGHT_DIR=<folder> npm test
```

`src/`: `http.js` and `auth.js` (requests, sign-in), `source.js` (live, version or file), `container.js` (a version and its
references), `compare.js` (what differs between two entities), `audit.js` (the checks), `commands.js` (raw data in, raw view out), `workspace.js` (drafts), `staging.js` (versions, environments, preview link), `write.js` (the one writer for tags, triggers and variables),
`helper-template.js` and `helper.js` (the test helper), `pagetest.js`, `browser.js`, `traffic.js` and `web.js` (`test`: the report, the browser, what may load, how it is fetched),
`confirm.js` (what a write needs first), `risks.js` (what is flagged), `redact.js` and `output.js` (the only way out).
`test/fixtures/web-container-export.json` is a made-up web container.

See `NOTICE` for credits.
