# Handoff: gtm-axi (delete this file before merging)

Branch `nah/gtm-axi`, not merged. `CLI/gtm-axi` is a Google Tag Manager CLI built with the `/nah` loop. All of it is
written and passes its tests against mocks. **Nothing has run against real Google.**

## Decisions by the owner
- Reads and writes. Writes go to drafts, saved versions and the user's own environments. **Nothing publishes to Live**: a person does that.
- Deleting workspaces and environments stays in Tag Manager's own UI.
- Preview links, and an experimental automatic page test with a helper tag; tracking is held back during the test.
- Do not merge until the live check below has passed and the owner agrees.
- Asked about but not approved: `--json` and funnels for `ga4-axi`.

## Done
1. Read, `--file` export, `--json`, redaction. 2. `diff` and `audit`. 3. Draft edits. 4. Versions, environments, `preview-link`.
5. `test-helper` and `test`. Each had a lean review, and its findings were fixed.
6. A review by an OpenAI model and a security review of the whole branch. Their findings are fixed in the commit before this file.

## Left
1. Done: re-check of those last fixes by an OpenAI model and an oracle. No must-fix at first; ten findings fixed, then two more from the
   re-review of those fixes, each with a regression test. Known and left: a `GTM_SERVICE_ACCOUNT_KEY` file that is not JSON is not reported
   as broken; third-party scripts whose address carries a query are loaded by `test`, not held back.
2. Pull request opened; it must be green. The browser job passes on GitHub. CodeRabbit's nine findings are fixed, except that a revert
   still goes ahead when its base is unknown: the dry-run says so and names `workspace sync`.
3. Live check on a **spare** container with an OAuth client (Desktop app, Tag Manager API enabled) and a test page:
   sign in; `overview`; `audit`; `diff`; edit a tag in a draft; `status`; `version create`; `environment point`; `preview-link`;
   `test-helper add`; `test`, compared with Tag Assistant; `test-helper remove`. Commands are in `CLI/gtm-axi/README.md`.
4. Fix what differs, delete this file, merge.

## Assumptions only the live check can settle
- custom template tags have the type `cvt_<containerId>_<templateId>`; the helper's permission JSON is accepted; Google keeps the template's notes, which carry our mark
- tag ids and the container id given by `addEventCallback` match the API's
- the preview link format (Google does not document it)
- the shape of quota errors, `workspaces/status`, trigger groups and built-in trigger ids
- how `create_version` behaves when the draft is behind the newest version
- an exported file uses upper-case enum values
- `workspace sync` moves the version a revert goes back to; Google returns the helper tag's `tagFiringOption`

## Running the tests
```bash
cd CLI/gtm-axi && npm ci && npm test                 # the browser tests are skipped without Playwright
GTM_AXI_BROWSER=required npm test                    # needs Playwright (PLAYWRIGHT_DIR=<folder with node_modules/playwright>)
```

## Ticket requirements
Copied from the local `tk` tickets, which are not in the repository.

### masat-23ci: gtm-axi: read a container (closed)

New CLI/gtm-axi for the Tag Manager API v2, modelled on CLI/ga4-axi (auth order, --manual and --code sign-in, errors, exit codes, help, update command).

#### Design

Left out: zones, folders, destinations, user permissions; server-container clients and transformations are only counted.

#### Acceptance Criteria

- accounts, containers <account>, overview, tags, triggers, variables, tag <id or name> (triggers, exceptions, setup and teardown, consent, variables resolved to names), versions
- container given as GTM-XXXX, accounts/x/containers/y, or GTM_CONTAINER; reads use the live version; --version <id> reads another
- --file <export.json> reads a Tag Manager export with no sign-in and no request
- --json on every read command, rows always an array
- requests are paced to 0.25 a second; a quota 403 is retried and told apart from an access 403
- secrets are redacted in every output, errors included: recursive over parameter lists and maps, by key, by sibling name, by entity name and by value pattern; environment authorizationCode always; custom HTML and template bodies are left out unless --full, which warns
- names and notes from the container are labelled untrusted in SKILL.md
- default login asks for tagmanager.readonly only
- request paths match the discovery document; npm test passes on mocks; README says not yet run live; README, CLI/gtm-axi/skills/gtm-axi/SKILL.md (not in the marketplace), NOTICE, rows in root README and CLAUDE.md, gtm-axi added to their sentences on --json

### masat-9fc9: gtm-axi: diff and audit (closed)

Compare versions and list things worth checking.

#### Design

Left out: unknown measurement id rule.

#### Acceptance Criteria

- diff [from] [to]: added, removed and changed entities with the changed fields; matched by id; metadata such as fingerprints and paths ignored; id lists compared without order; default is live against the previous saved version, labelled as possibly never published
- audit reports: paused tags, tags past their schedule, tags with nothing to fire them, unused triggers and variables, references to missing ones, exact duplicates, Universal Analytics tags, tags sharing one Google tag id (as information)
- built-in triggers (All Pages, Initialization, Consent Initialization and other ids in that range), built-in variables, trigger groups, exceptions, setup and teardown by name, lookup tables, custom HTML, templates and gtagConfig all count as references
- consent notSet is one count, not a finding per tag
- wording is check, never broken; output says experimental; web containers only
- both work with --file; tests hold a healthy container that yields no finding

### masat-m6er: gtm-axi: edit drafts (closed)

Writes to workspaces only, never the live container.

#### Design

Left out: templates, folders, zones, clients, transformations, bulk update, conflict resolution (Tag Manager link instead).

#### Acceptance Criteria

- auth login --write adds tagmanager.edit.containers; no write works with the read-only login
- workspaces, workspace create, rename, sync, status (full draft diff, conflicts, Tag Manager link); deleting one is refused with the link
- create, update and delete for tag, trigger and variable; pause and unpause tag; revert; built-ins list and enable
- every write needs --yes; entity writes also need an explicit --workspace; --dry-run shows before and after and prints the fingerprint; the write takes that fingerprint and is refused when the item changed since
- update merges parameters by key onto the unredacted entity (--param key=value, or --body); a body holding the redaction marker is refused
- delete lists what references the item and needs --force when something does
- creates and other POSTs are never retried after a network error or 5xx; the message says to check status
- dry-run and status flag custom HTML, custom JavaScript, new script hosts, all-pages triggers and consent changes
- no raw write command
- README, SKILL.md, root README and CLAUDE.md updated: gtm-axi named beside gmc-axi as writing only with --yes, never to Live

### masat-0d0w: gtm-axi: versions, environments and preview link (closed)

Save a draft as a version and test it without publishing.

#### Design

Left out: publish, rollback, set_latest, quick_preview, reauthorize.

#### Acceptance Criteria

- auth login --staging adds tagmanager.edit.containerversions to the write scopes; the publish scope is never requested and no command publishes to Live
- version create --workspace <w> --name <n> --yes: says beforehand that Google deletes the workspace, prints the new workspace and version, exits 1 on a compiler or sync error
- environments list, show; environment create and update (name, description, url) need --yes and support --dry-run
- environment point <name> --version <id>: only environments of type user; shows old and new version, warns that any site carrying its snippet gets the change, needs --yes and --confirm with the environment name; reads the result back; workspaceId is never sent
- deleting an environment and changing Live or Latest are refused with the Tag Manager link
- preview-link <environment> --url <page> prints the Tag Assistant link, with a warning that it is a secret and that testing sends real data; labelled best effort; the code appears nowhere else

### masat-okgs: gtm-axi: automatic tag test (closed)

Load a page with the preview version in a hidden browser and report what fired. Experimental until compared with Tag Assistant on a real container.

#### Design

Left out: reading Tag Assistant exports (needs a sample), scripted clicks, sending real hits, proxied or renamed gtm.js loaders.

#### Acceptance Criteria

- test-helper add and remove --workspace <w>: a small template tag that uses addEventCallback and only reports to the test browser; does nothing for normal visitors; status and version create warn while it is present, and the version name says so; add and remove need --yes and support --dry-run like every other draft write
- test <url> --environment <name>: swaps the page gtm.js for the preview one; reports per event the tags fired with name, status and time, tags not seen, data layer events, consent state and attempted requests by vendor
- tracking requests are answered with a stub and never reach the vendor; unknown third-party POSTs too; no option lets them through
- no clicks, forms or purchases
- not tested, never passed, unless exactly one swap loaded and the helper reported; not seen is never called broken
- Playwright is optional: without it the command says how to install it and all other commands work
- a browser test against a local page and a fake gtm.js runs where Playwright is present and is skipped elsewhere; CI runs it once

### masat-gqrh: gtm-axi: final validation (in_progress)

After the other gtm-axi tickets.

#### Design

Surfaces: CLI, API schema, CI reached; live Tag Manager not reached (no credentials, user step); headless browser reached only with system libraries unpacked by hand here, so CI runs the browser test.

#### Acceptance Criteria

1. runner: npm ci and npm test in every CLI/*-axi and at the root
2. runner: manifests and agents in sync; git status clean
3. runner: every command has --help; no credentials exits as documented
4. architect: every request path and scope against the discovery document; secrets and private data scan
5. architect: code-reviewer as .nah/protocol.md names it (OpenAI; say so if the back-up gpt-6.1-sol runs) and an oracle on scopes, redaction and the write guards
6. architect: CI green on the pull request; merge after the user agrees
7. user: on a spare container: sign in, audit, edit a draft, save a version, point an environment, open the preview link, run test and compare with Tag Assistant
