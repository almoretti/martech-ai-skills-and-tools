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
1. **Re-check of those last fixes** by both reviewers (not done). They were:
   - the `version create` fingerprint covers the newest version and conflicts; every fingerprint covers the exact change asked for
   - a write that Google stored differently exits 1 (`NOT_SAVED`)
   - `audit` finds missing references in `gtagConfig` and typed references
   - the page test loads only the page, scripts, styles, fonts and own pictures without a query
   - SSRF guard pins the typed address; browser sandbox and minimal environment; leaving for another site is stopped
   - sign-in uses state and PKCE
2. Open a pull request and get CI green. The browser job in `cli-tests.yml` has never run on GitHub.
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

## Running the tests
```bash
cd CLI/gtm-axi && npm ci && npm test                 # the browser tests are skipped without Playwright
GTM_AXI_BROWSER=required npm test                    # needs Playwright (PLAYWRIGHT_DIR=<folder with node_modules/playwright>)
```
