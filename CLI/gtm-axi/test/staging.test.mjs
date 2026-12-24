// Versions, environments and the preview link against a mocked Tag Manager: no credentials or network needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OAuth2Client } from "google-auth-library";
import { main } from "../src/cli.js";
import { normalise } from "../src/container.js";
import { request } from "../src/http.js";
import { present } from "../src/output.js";
import { createRedactor, REDACTED } from "../src/redact.js";
import { landing, signInLink } from "./sign-in.mjs";

const EXPORT = JSON.parse(readFileSync(new URL("fixtures/web-container-export.json", import.meta.url), "utf8"));
const PATH = "accounts/6000000001/containers/70000001";
const SCOPE = "https://www.googleapis.com/auth/tagmanager.";
const [READONLY, EDIT, VERSIONS] = ["readonly", "edit.containers", "edit.containerversions"].map((s) => SCOPE + s);
const CODE = "FAKEcode-with_noDigits"; // no digit: the redactor's guess at what is a secret would miss it

// From Google's discovery document (revision 20261217): method, path and query parameters.
const C = "accounts/\\d+/containers/\\d+";
const DISCOVERY = [
  ["GET", "accounts/containers:lookup", ["tagId"]],
  ["GET", C, []],
  ["GET", `${C}/version_headers`, ["pageToken"]],
  ["GET", `${C}/version_headers:latest`, []],
  ["GET", `${C}/versions/\\d+`, []],
  ["GET", `${C}/workspaces`, ["pageToken"]],
  ["GET", `${C}/workspaces/\\d+/status`, []],
  ["GET", `${C}/workspaces/\\d+/templates`, ["pageToken"]],
  ["POST", `${C}/workspaces/\\d+:create_version`, []],
  ["GET", `${C}/environments`, ["pageToken"]],
  ["POST", `${C}/environments`, []],
  ["GET", `${C}/environments/\\d+`, []],
  ["PUT", `${C}/environments/\\d+`, ["fingerprint"]],
].map(([method, path, query]) => ({ method, path: new RegExp(`^/tagmanager/v2/${path}$`), query }));

const ids = { accountId: "6000000001", containerId: "70000001" };
function tagManager(edit = () => {}) {
  const version = normalise(EXPORT.containerVersion);
  const tag = { ...structuredClone(version.tag.find((t) => t.tagId === "15")), consentSettings: { consentStatus: "notNeeded" } };
  const environment = (environmentId, name, type, rest) => ({ ...ids, environmentId, name, type, fingerprint: `5${environmentId}`, authorizationCode: CODE, authorizationTimestamp: "2026-01-01T00:00:00Z", path: `${PATH}/environments/${environmentId}`, ...rest });
  const gtm = {
    version, changes: [{ changeStatus: "updated", tag }], conflicts: [],
    environments: [environment("1", "Live", "live"), environment("2", "Latest", "latest"), environment("4", "Staging", "user", { description: "QA", url: "https://staging.example.com", enableDebug: true, containerVersionId: "5", workspaceId: "8" })],
    created: { containerVersion: { containerVersionId: "8", name: "Test" }, newWorkspacePath: `${PATH}/workspaces/6`, syncStatus: {} },
    answer: undefined, // (method, path, n) => { status, body } in place of the real answer; n counts the calls
  };
  edit(gtm);
  return gtm;
}

function reply(gtm, method, path, body) {
  if (path.endsWith("containers:lookup")) return { path: PATH };
  if (path === PATH) return { publicId: "GTM-TEST001" };
  if (path.endsWith("version_headers:latest")) return { containerVersionId: "7" };
  if (path.endsWith("version_headers")) return { containerVersionHeader: [{ containerVersionId: "5", name: "Five" }, { containerVersionId: "7", name: "Seven" }] };
  if (path.includes("/versions/")) return gtm.version;
  if (path.endsWith("/workspaces")) return { workspace: [{ ...ids, workspaceId: "3", name: "Checkout", fingerprint: "900" }] };
  if (path.endsWith("/templates")) return { template: gtm.templates };
  if (path.endsWith("/status")) return { workspaceChange: gtm.changes, mergeConflict: gtm.conflicts };
  if (path.endsWith(":create_version")) return gtm.created;
  if (path.endsWith("/environments")) return method === "GET" ? { environment: gtm.environments } : { ...ids, ...body, environmentId: "9", authorizationCode: CODE };
  const at = gtm.environments.findIndex((e) => path.endsWith(`/${e.environmentId}`));
  // a PUT replaces: what is not sent is gone
  if (method === "PUT") gtm.environments[at] = { ...ids, ...body, environmentId: gtm.environments[at].environmentId, fingerprint: "600", authorizationCode: CODE };
  return gtm.environments[at];
}

async function run(argv, { gtm = tagManager(), env = { GTM_CONFIG_DIR: "/nonexistent" } } = {}) {
  let out = "";
  const calls = [];
  const access = [];
  const fetchImpl = async (url, { method, body }) => {
    const u = new URL(url);
    const known = DISCOVERY.find((m) => m.method === method && m.path.test(u.pathname));
    assert.ok(known, `${method} ${u.pathname} is not in the discovery document`);
    for (const k of u.searchParams.keys()) assert.ok(known.query.includes(k), `${k} is no parameter of ${method} ${u.pathname}`);
    const path = u.pathname.replace("/tagmanager/v2/", "");
    const sent = body && JSON.parse(body);
    calls.push({ method, path, query: Object.fromEntries(u.searchParams), body: sent });
    const { status = 200, body: data } = gtm.answer?.(method, path, calls.length) || { body: reply(gtm, method, path, sent) };
    return { ok: status < 400, status, headers: new Map(), text: async () => JSON.stringify(data ?? {}) };
  };
  let clock = 0;
  process.exitCode = 0;
  await main({ argv, env, fetchImpl, getAuthHeaders: async (_env, a) => (access.push(a), {}), now: () => clock, sleep: async (ms) => void (clock += ms), stdout: { write: (s) => (out += s) } });
  const code = process.exitCode;
  process.exitCode = 0;
  return { out, code, calls, access, writes: calls.filter((c) => c.method !== "GET") };
}
const dry = async (argv, options) => {
  const r = await run([...argv, "--dry-run", "--json"], options);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.writes, []);
  return JSON.parse(r.out);
};
const refusing = (gtm, status, message = "nope") => ((gtm.answer = (method) => method !== "GET" && { status, body: { error: { message } } }), gtm);
const signedIn = (t, ...scopes) => {
  const dir = mkdtempSync(join(tmpdir(), "gtm-axi-"));
  t.after(() => rmSync(dir, { recursive: true }));
  if (scopes.length) writeFileSync(join(dir, "credentials.json"), JSON.stringify({ refresh_token: "x", scopes }));
  return { GTM_CONFIG_DIR: dir };
};

const printed = async (argv, options) => (await dry(argv, options)).fingerprint;
const VERSION = ["version", "create", PATH, "--workspace", "Checkout", "--name", "Test"];
const DRAFT = await printed(VERSION);
const SAVE = [...VERSION, "--yes", "--fingerprint", DRAFT];
const CREATE = ["environment", "create", PATH, "--name", "QA 2", "--url", "https://qa.example.com/"];
const CREATED = await printed(CREATE);
const UPDATE = ["environment", "update", PATH, "Staging", "--description", "new"];
const UPDATED = await printed(UPDATE);
const POINT = ["environment", "point", PATH, "Staging", "--version", "7"];
const POINTED = await printed(POINT);
const CONFIRMED = ["--yes", "--fingerprint", POINTED, "--confirm", "Staging"];
const PREVIEW = ["preview-link", PATH, "Staging", "--url", "https://staging.example.com/cart?a=1&b=two words"];
const SENT = [[VERSION, ["--yes", "--fingerprint", DRAFT]], [CREATE, ["--yes", "--fingerprint", CREATED]], [UPDATE, ["--yes", "--fingerprint", UPDATED]], [POINT, CONFIRMED]];

test("only listed writes are sent, and none that publishes, whatever a command would ask for", async () => {
  const ctx = (write) => ({ write, env: {}, getAuthHeaders: async () => ({}), fetchImpl: async () => assert.fail("sent"), redactor: createRedactor() });
  const refused = [
    ...["GET", "POST", "PUT", "DELETE"].flatMap((method) => [`${PATH}/versions/7:publish`, `${PATH}/versions/7:set_latest`, `${PATH}/environments/4:reauthorize`, `${PATH}/workspaces/3:quick_preview`].map((path) => [method, path])),
    ["DELETE", `${PATH}/environments/4`], ["DELETE", `${PATH}/versions/7`], ["PUT", `${PATH}/versions/7`], ["DELETE", `${PATH}/workspaces/3`], ["PUT", `${PATH}/workspaces/3/templates/1`], ["POST", `${PATH}/workspaces/3/templates:import_from_gallery`], ["POST", `${PATH}/workspaces/3/templates/1:revert`], ["DELETE", PATH], ["PUT", PATH], ["PATCH", `${PATH}/environments/4`],
    ["POST", `${PATH}/workspaces/3/tags/1:publish`], ["POST", `${PATH}/workspaces/3:bulk_update`], ["POST", `${PATH}/environments/4`], ["PUT", `${PATH}/environments/4/../../versions/7`], ["POST", `${PATH}/versions/7%3Apublish`],
    ["GET", `${PATH}/versions/7?x=:publish`], ["GET", `${PATH}/versions/7%3Apublish`],
  ];
  for (const [method, path] of refused) for (const write of [undefined, "edit", "staging"]) await assert.rejects(request(ctx(write), path, {}, { method }), /^Error: refused/, `${method} ${path}`);
  await assert.rejects(request(ctx("edit"), `${PATH}/workspaces/3:create_version`, {}, { method: "POST" }), /^Error: refused/);
  await assert.rejects(request(ctx(), `${PATH}/environments/4`, {}, { method: "PUT" }), /^Error: refused/);
});

test("each write needs --yes, and environment changes the fingerprint and point --confirm, before any request", async () => {
  for (const [argv, flags] of SENT) {
    for (const wrong of [[], ...flags.map((f, i) => (f.startsWith("--") ? flags.toSpliced(i, f === "--yes" ? 1 : 2) : undefined)).filter(Boolean)]) {
      const r = await run([...argv, ...wrong]);
      assert.equal(r.code, 2, [...argv, ...wrong].join(" "));
      assert.equal(r.calls.length, 0);
    }
    const r = await run([...argv, ...flags]);
    assert.equal(r.code, 0, r.out);
    assert.equal(r.writes.length, 1);
    assert.deepEqual(r.access, [argv === VERSION ? "staging" : "edit"]);
    assert.deepEqual((await run([...argv, "--dry-run"])).access, [undefined]);
  }
  for (const argv of [["version", "publish", PATH, "7"], ["version"], ["environment"], ["environment", "point", PATH, "Staging"], ["environment", "point", PATH, "Staging", "--version", "live"], ["environment", "update", PATH, "Staging", "--dry-run"], ["environment", "create", PATH, "--name", "x", "--url", "javascript:alert(1)", "--dry-run"], ["environment", "update", PATH, "Staging", "--name", REDACTED, "--dry-run"]]) {
    const r = await run(argv);
    assert.deepEqual([r.code, r.calls.length], [2, 0], argv.join(" "));
  }
});

test("auth login --staging adds the versions scope, never the publish one; --write does not save versions", async (t) => {
  const env = { ...signedIn(t), GTM_CLIENT_ID: "i", GTM_CLIENT_SECRET: "s" };
  const link = await run(["auth", "login", "--manual", "--staging"], { env });
  assert.deepEqual(signInLink(link).searchParams.get("scope").split(" "), [READONLY, EDIT, VERSIONS]);
  assert.match(link.out, /auth login --staging --code/);
  let scope = `${READONLY} ${EDIT}`;
  t.mock.method(OAuth2Client.prototype, "getToken", async () => ({ tokens: { refresh_token: "r", scope } }));
  const login = async () => run(["auth", "login", "--staging", "--code", landing(await run(["auth", "login", "--manual", "--staging"], { env }))], { env });
  assert.match((await login()).out, /did not grant the versions scope[\s\S]*--staging/);
  scope += ` ${VERSIONS}`;
  assert.equal((await login()).code, 0);
  assert.match((await run(["auth"], { env })).out, /access: staging/);
  assert.equal((await run(SAVE, { env })).code, 0);

  const write = signedIn(t, READONLY, EDIT);
  const r = await run(SAVE, { env: write });
  assert.deepEqual([r.code, r.calls.length], [1, 0]);
  assert.match(r.out, /cannot save versions[\s\S]*auth login --staging/);
  assert.match((await dry(VERSION, { env: write })).help.join(), /auth login --staging/);
  assert.equal((await run([...POINT, ...CONFIRMED], { env: write })).code, 0);
  assert.equal((await run([...POINT, ...CONFIRMED], { env: signedIn(t, READONLY) })).calls.length, 0);
});

test("version create: the dry-run shows the whole draft, its flags and conflicts, and that the workspace is deleted", async () => {
  const gtm = tagManager((g) => (g.conflicts = [{ entityInWorkspace: { changeStatus: "updated", tag: g.changes[0].tag }, entityInBaseVersion: { tag: g.version.tag[0] } }]));
  const plan = await dry(VERSION, { gtm });
  assert.deepEqual(plan.rows.map((x) => [x.change, x.id, x.flagged]), [["changed", "15", ["custom HTML", "consent settings changed"]]]);
  assert.ok(plan.rows[0].fields.some((f) => f.field === "consentSettings.consentStatus"));
  assert.equal(plan.conflicts.length, 1);
  assert.match(plan.deletes_workspace, /Google deletes workspace 3/);
  assert.match(plan.would, /Latest environment shows the new version at once/);
});

test("version create: says beforehand that the workspace goes, then prints the version and the new workspace", async (t) => {
  const said = [];
  t.mock.method(process.stderr, "write", (s) => said.push(s));
  const gtm = tagManager((g) => (g.answer = (method) => void (method === "POST" && said.push("sent"))));
  const r = await run([...SAVE, "--json"], { gtm });
  t.mock.restoreAll();
  assert.match(said[0], /Google deletes that workspace/);
  assert.equal(said[1], "sent");
  assert.deepEqual([r.writes[0].path, r.writes[0].body], [`${PATH}/workspaces/3:create_version`, { name: "Test" }]);
  const doc = JSON.parse(r.out);
  assert.deepEqual([doc.version, doc.new_workspace_id, doc.deleted_workspace_id], ["8", "6", "3"]);
  assert.match(doc.link, /workspaces\/6$/);
});

test("version create: a compiler or sync error, a conflict and an unconfirmed version exit 1 and name what there is", async () => {
  for (const [created, code] of [[{ compilerError: true }, "COMPILER_ERROR"], [{ syncStatus: { syncError: true } }, "SYNC_FAILED"], [{ syncStatus: { mergeConflict: true } }, "SYNC_FAILED"]]) {
    const r = await run(SAVE, { gtm: tagManager((g) => Object.assign(g.created, created)) });
    assert.equal(r.code, 1);
    assert.match(r.out, new RegExp(code));
    assert.match(r.out, /version 8[\s\S]*new workspace is 6/);
  }
  const empty = await run(SAVE, { gtm: tagManager((g) => (g.created = {})) });
  assert.equal(empty.code, 1);
  assert.match(empty.out, /OUTCOME_UNKNOWN/);
});

test("version create: a reply without the new workspace, or without the version, is no success", async () => {
  for (const [edit, text] of [
    [(made) => delete made.newWorkspacePath, /did not confirm the new workspace: version 8 was named[\s\S]*OUTCOME_UNKNOWN[\s\S]*No new workspace was named/],
    [(made) => (made.newWorkspacePath = PATH), /did not confirm the new workspace[\s\S]*OUTCOME_UNKNOWN/],
    [(made) => delete made.containerVersion, /did not confirm the version: no version was named[\s\S]*OUTCOME_UNKNOWN[\s\S]*new workspace is 6/],
  ]) {
    const r = await run(SAVE, { gtm: tagManager((g) => void edit(g.created)) });
    assert.deepEqual([r.code, r.writes.length], [1, 1]);
    assert.match(r.out, text);
    assert.doesNotMatch(r.out, /version saved/);
  }
});

test("version create: the dry-run's fingerprint is that of the whole draft, and a draft that changed since is not saved", async () => {
  const trigger = { triggerId: "91", name: "Z", type: "click", fingerprint: "191" };
  const two = (g) => g.changes.push({ changeStatus: "added", trigger });
  const printedFor = (edit) => printed(VERSION, { gtm: tagManager(edit) });
  const plan = await dry(VERSION);
  assert.match(plan.fingerprint, /^[0-9a-f]{16}$/);
  assert.ok(plan.help.some((h) => h.includes(`--yes --fingerprint ${DRAFT}`)));
  // neither the order of items and fields nor an unchanged item matters
  const reordered = (g) => {
    two(g);
    g.changes = [{ changeStatus: "none", tag: g.version.tag[0] }, ...g.changes.reverse().map((x) => Object.fromEntries(Object.entries(x).reverse()))];
  };
  assert.equal(await printedFor(reordered), await printedFor(two));

  const changed = [
    two,
    (g) => (g.changes = []),
    (g) => (g.changes[0].tag.fingerprint = "99"),
    (g) => (g.changes[0].changeStatus = "deleted"),
    (g) => g.changes.push({ changeStatus: "added", somethingNew: { name: "x", fingerprint: "1" } }),
    (g) => (g.version.containerVersionId = "9"), // someone saved another version
    (g) => (g.version.fingerprint = "99"),
    (g) => (g.conflicts = [{ entityInWorkspace: { tag: g.changes[0].tag }, entityInBaseVersion: { tag: g.version.tag[0] } }]),
  ];
  for (const edit of changed) {
    const r = await run(SAVE, { gtm: tagManager((g) => void edit(g)) });
    assert.deepEqual([r.code, r.writes.length], [1, 0]);
    assert.match(r.out, /`?Checkout`? changed since that dry-run[\s\S]*nothing was sent[\s\S]*CHANGED_SINCE/);
  }
  const r = await run(SAVE);
  assert.deepEqual(r.calls.slice(-4).map((c) => c.path), [`${PATH}/version_headers:latest`, `${PATH}/versions/7`, `${PATH}/workspaces/3/status`, `${PATH}/workspaces/3:create_version`]);
});

test("--yes with another name, version, address or environment than the dry-run was given is refused", async () => {
  const twin = () => tagManager((g) => g.environments.push({ ...g.environments[2], environmentId: "5", name: "QA" })); // only the id differs
  for (const [argv, fingerprint] of [
    [VERSION.with(-1, "Other"), DRAFT],
    [CREATE.with(-1, "https://other.example.com/"), CREATED],
    [UPDATE.with(-1, "other"), UPDATED],
    [["environment", "update", PATH, "QA", "--description", "new"], UPDATED],
    [["environment", "point", PATH, "QA", "--version", "7", "--confirm", "QA"], POINTED],
    [UPDATE, POINTED],
  ]) {
    const r = await run([...argv, "--yes", "--fingerprint", fingerprint], { gtm: twin() });
    assert.deepEqual([r.code, r.writes.length], [1, 0], argv.join(" "));
    assert.match(r.out, /CHANGED_SINCE/);
  }
  const seven = tagManager((g) => (g.answer = (_m, path) => path.endsWith("version_headers") && { body: { containerVersionHeader: ["7", "8"].map((containerVersionId) => ({ containerVersionId })) } }));
  assert.match((await run([...POINT.with(-1, "8"), ...CONFIRMED], { gtm: seven })).out, /CHANGED_SINCE/);
});

test("a version or a new environment stored otherwise than asked exits 1 and names the fields", async () => {
  const named = await run(SAVE, { gtm: tagManager((g) => (g.created.containerVersion.name = "Other")) });
  assert.equal(named.code, 1);
  assert.match(named.out, /version 8[\s\S]*not as asked[\s\S]*name[\s\S]*NOT_SAVED[\s\S]*new workspace is 6/);
  const made = await run([...CREATE, "--yes", "--fingerprint", CREATED], { gtm: tagManager((g) => (g.answer = (method) => method === "POST" && { body: { ...ids, environmentId: "9", name: "QA 2", type: "user" } })) });
  assert.equal(made.code, 1);
  assert.match(made.out, /environment 9[\s\S]*url[\s\S]*NOT_SAVED/);
});

test("no write is repeated after a 5xx, nor a version after a quota refusal; the message says where to look", async () => {
  for (const [argv, flags] of SENT) {
    const r = await run([...argv, ...flags], { gtm: refusing(tagManager(), 503) });
    assert.deepEqual([r.code, r.writes.length], [1, 1]);
    assert.match(r.out, argv === VERSION ? /OUTCOME_UNKNOWN[\s\S]*gtm-axi versions accounts/ : /OUTCOME_UNKNOWN[\s\S]*gtm-axi environments accounts/);
  }
  const quota = await run(SAVE, { gtm: refusing(tagManager(), 429) });
  assert.equal(quota.writes.length, 1);
  assert.match((await run(SAVE, { gtm: refusing(tagManager(), 403) })).out, /Approve access[\s\S]*auth login --staging/);
});

test("environment create and update send allowed fields only, and an update keeps the rest", async () => {
  const [{ body: made }] = (await run([...CREATE, "--yes", "--fingerprint", CREATED])).writes;
  assert.deepEqual(made, { type: "user", name: "QA 2", url: "https://qa.example.com/" });
  assert.equal((await run(["environment", "create", PATH, "--name", "Staging", "--yes", "--fingerprint", "x"])).code, 1);
  assert.deepEqual((await dry(CREATE)).fields.map((f) => f.field).sort(), ["name", "type", "url"]);

  const plan = await dry(UPDATE);
  assert.deepEqual([plan.fields], [[{ field: "description", before: "QA", after: "new" }]]);
  const r = await run([...UPDATE, "--yes", "--fingerprint", UPDATED]);
  assert.deepEqual(r.writes, [{ method: "PUT", path: `${PATH}/environments/4`, query: { fingerprint: "54" }, body: { type: "user", name: "Staging", description: "new", url: "https://staging.example.com", enableDebug: true, containerVersionId: "5" } }]);
  assert.deepEqual(r.calls.slice(-3).map((c) => c.method), ["GET", "PUT", "GET"]);
  assert.match((await run(["environment", "update", PATH, "4", "--description", "QA", "--yes", "--fingerprint", "x"])).out, /nothing was sent/);

  const draft = tagManager((g) => delete g.environments[2].containerVersionId);
  const cut = await run([...UPDATE, "--yes", "--fingerprint", UPDATED], { gtm: draft });
  assert.deepEqual([cut.code, cut.writes.length], [1, 0]);
});

test("environment update stops when the last read lacks the version the list showed, or has another", async () => {
  for (const containerVersionId of [undefined, "7"]) {
    const gtm = tagManager((g) => (g.answer = (method, path) => method === "GET" && path.endsWith("/environments/4") && { body: { ...g.environments[2], containerVersionId } }));
    const r = await run([...UPDATE, "--yes", "--fingerprint", UPDATED], { gtm });
    assert.deepEqual([r.code, r.writes.length], [1, 0]);
    assert.match(r.out, /showed version 5, and now (none|7)[\s\S]*CHANGED_SINCE/);
  }
});

test("environment point: old and new version, the warning, the exact name, and no workspaceId", async () => {
  const plan = await dry(POINT);
  assert.deepEqual([plan.old_version, plan.new_version], ["5 (Five)", "7 (Seven)"]);
  assert.match(plan.warning, /publishing[\s\S]*every site that carries its snippet/);
  const wrong = await run([...POINT, "--yes", "--fingerprint", POINTED, "--confirm", "staging"]);
  assert.deepEqual([wrong.code, wrong.writes.length], [2, 0]);
  const r = await run([...POINT, ...CONFIRMED]);
  assert.equal(r.writes[0].body.containerVersionId, "7");
  assert.ok(!("workspaceId" in r.writes[0].body) && !("authorizationCode" in r.writes[0].body));
  assert.match(r.out, /read back[\s\S]*every site that carries its snippet/);
  assert.match((await run(["environment", "point", PATH, "Staging", "--version", "5", ...CONFIRMED])).out, /already: nothing was sent/);
  assert.match((await run(["environment", "point", PATH, "Staging", "--version", "6", ...CONFIRMED])).out, /no version 6/);
  assert.match((await run(["environment", "point", "--help"])).out, /Pointing is publishing/);
});

test("Live and Latest are never changed and no environment is deleted: the Tag Manager link instead", async () => {
  for (const [name, change] of [["Live", ["--version", "7"]], ["Latest", ["--version", "7"]], ["1", ["--url", "https://example.com/"]]]) {
    const argv = ["environment", change[0] === "--url" ? "update" : "point", PATH, name, ...change];
    for (const flags of [["--dry-run"], ["--yes", "--fingerprint", "51", ...(change[0] === "--url" ? [] : ["--confirm", name])]]) {
      const r = await run([...argv, ...flags]);
      assert.deepEqual([r.code, r.writes.length], [1, 0]);
      assert.match(r.out, /own environment[\s\S]*https:\/\/tagmanager\.google\.com\//);
    }
  }
  const gone = await run(["environment", "delete", PATH, "Staging", "--yes"]);
  assert.deepEqual([gone.code, gone.writes.length], [1, 0]);
  assert.match(gone.out, /https:\/\/tagmanager\.google\.com\//);
});

test("type and fingerprint are read again just before the write, and what was stored just after", async () => {
  const single = (edit) => tagManager((g) => {
    let reads = 0;
    g.answer = (method, path) => method === "GET" && path.endsWith("/environments/4") && edit(g.environments[2], ++reads);
  });
  for (const [change, text] of [[{ type: "live" }, /own environment/], [{ fingerprint: "99" }, /CHANGED_SINCE/]]) {
    const r = await run([...POINT, ...CONFIRMED], { gtm: single((e) => ({ body: { ...e, ...change } })) });
    assert.deepEqual([r.code, r.writes.length], [1, 0]);
    assert.match(r.out, text);
  }
  const ignored = await run([...POINT, ...CONFIRMED], { gtm: single((e, n) => n === 2 && { body: { ...e, containerVersionId: "5" } }) });
  assert.equal(ignored.code, 1);
  assert.match(ignored.out, /does not hold what was sent: containerVersionId[\s\S]*NOT_SAVED/);
  const unread = await run([...POINT, ...CONFIRMED], { gtm: single((e, n) => n === 2 && { status: 403, body: {} }) });
  assert.equal(unread.code, 1);
  assert.match(unread.out, /took the change, but reading it back failed[\s\S]*OUTCOME_UNKNOWN/);
});

test("preview-link prints the link once, with its warnings", async () => {
  const r = await run([...PREVIEW, "--json"]);
  assert.equal(r.code, 0, r.out);
  const doc = JSON.parse(r.out);
  assert.equal(doc.preview_link, `https://www.googletagmanager.com/start_preview/gtm?id=GTM-TEST001&gtm_auth=${CODE}&gtm_preview=env-4&gtm_debug=x&url=https%3A%2F%2Fstaging.example.com%2Fcart%3Fa%3D1%26b%3Dtwo%2520words`);
  assert.equal(r.out.split(CODE).length, 2);
  assert.match(doc.warning, /secret[\s\S]*real data/);
  assert.match(doc.status, /best effort/);
  assert.ok((await run(PREVIEW)).out.includes(doc.preview_link));
  for (const page of ["staging.example.com", "javascript:alert(1)", "file:///etc/passwd", "https://user:abcd1234@example.com/", "https://example.com/?api_key=abc"]) {
    const bad = await run(["preview-link", PATH, "Staging", "--url", page]);
    assert.deepEqual([bad.code, bad.calls.length], [2, 0], page);
    assert.doesNotMatch(bad.out, /abc/);
  }
  assert.equal((await run(["preview-link", PATH, "Staging"])).code, 2);
  const none = await run(PREVIEW, { gtm: tagManager((g) => delete g.environments[2].authorizationCode) });
  assert.equal(none.code, 1);
});

test("an environment's code shows nowhere but in that link", async () => {
  const all = [["environments", PATH], ["environment", "show", PATH, "Staging"], ["environment", "delete", PATH, "Staging"], ["environment", "show", PATH, "nothing"], ["preview-link", PATH, "nothing", "--url", "https://example.com/"], ...SENT.flatMap(([argv, flags]) => [[...argv, ...flags], [...argv, "--dry-run"]])];
  for (const argv of all) {
    for (const json of [[], ["--json"]]) {
      // Google puts the code wherever it can: names, texts, links and errors of writes
      const leaky = () => tagManager((g) => Object.assign(g.environments[2], { description: `code ${CODE}`, tagManagerUrl: `https://tagmanager.google.com/#/x?c=${CODE}` }));
      const r = await run([...argv, ...json], { gtm: leaky() });
      assert.ok(!r.out.includes(CODE), argv.join(" "));
      if (argv[0] === "version") continue; // reads no environment
      const failed = await run([...argv, ...json], { gtm: refusing(leaky(), 400, `bad ${CODE}`) });
      assert.ok(!failed.out.includes(CODE), `${argv.join(" ")} with an error`);
    }
  }
  const failed = await run(PREVIEW, { gtm: tagManager((g) => (g.answer = (m, path) => path === PATH && { status: 400, body: { error: { message: `bad ${CODE}` } } })) });
  assert.equal(failed.code, 1);
  assert.ok(!failed.out.includes(CODE));
});

test("the output step builds the link for no other command", async () => {
  const redactor = createRedactor();
  redactor.learn({ authorizationCode: CODE });
  const result = async () => ({ view: { note: CODE }, preview: { container: "GTM-X", environmentId: "4", page: "https://example.com/", code: CODE } });
  assert.deepEqual(await present({ redactor }, result)([]), { note: REDACTED });
  const shown = await present({ redactor }, result, { mayShowPreview: true })([]);
  assert.equal(shown.note, REDACTED);
  assert.ok(shown.preview_link.includes(CODE));
});
