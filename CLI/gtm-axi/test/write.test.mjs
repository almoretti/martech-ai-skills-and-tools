// Writes against a mocked workspace that changes as Tag Manager's would: no credentials or network needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OAuth2Client } from "google-auth-library";
import { main } from "../src/cli.js";
import { normalise } from "../src/container.js";
import { REDACTED } from "../src/redact.js";
import { landing, signInLink } from "./sign-in.mjs";

const EXPORT = JSON.parse(readFileSync(new URL("fixtures/web-container-export.json", import.meta.url), "utf8"));
const PATH = "accounts/6000000001/containers/70000001";
const WS = `${PATH}/workspaces/3`;
const READONLY = "https://www.googleapis.com/auth/tagmanager.readonly";
const EDIT = "https://www.googleapis.com/auth/tagmanager.edit.containers";
const LISTS = { tags: "tag", triggers: "trigger", variables: "variable", templates: "customTemplate", zones: "zone", gtag_config: "gtagConfig", clients: "client", transformations: "transformation" };
const T = (key, value) => ({ type: "template", key, value });

// The methods used, from Google's discovery document (revision 20261217): the query parameters each takes.
const C = "accounts/\\d+/containers/\\d+";
const DISCOVERY = [
  ["GET", "accounts/containers:lookup", ["tagId"]],
  ["GET", C, []],
  ["GET", `${C}/version_headers:latest`, []],
  ["GET", `${C}/versions/\\d+`, []],
  ["GET", `${C}/workspaces`, ["pageToken"]],
  ["POST", `${C}/workspaces`, []],
  ["PUT", `${C}/workspaces/\\d+`, ["fingerprint"]],
  ["GET", `${C}/workspaces/\\d+/status`, []],
  ["POST", `${C}/workspaces/\\d+:sync`, []],
  ["GET", `${C}/workspaces/\\d+/(tags|triggers|variables|templates|zones|gtag_config|clients|transformations|built_in_variables)`, ["pageToken"]],
  ["POST", `${C}/workspaces/\\d+/(tags|triggers|variables)`, []],
  ["POST", `${C}/workspaces/\\d+/built_in_variables`, ["type"]],
  ["GET", `${C}/workspaces/\\d+/(tags|triggers|variables)/\\d+`, []],
  ["PUT", `${C}/workspaces/\\d+/(tags|triggers|variables)/\\d+`, ["fingerprint"]],
  ["DELETE", `${C}/workspaces/\\d+/(tags|triggers|variables)/\\d+`, []],
  ["POST", `${C}/workspaces/\\d+/(tags|triggers|variables)/\\d+:revert`, ["fingerprint"]],
].map(([method, path, query]) => ({ method, path: new RegExp(`^/tagmanager/v2/${path}$`), query }));

function tagManager(edit = () => {}) {
  const base = normalise(EXPORT.containerVersion);
  const draft = structuredClone(base);
  for (const [key, id] of [["tag", "tagId"], ["trigger", "triggerId"], ["variable", "variableId"]]) for (const e of draft[key]) Object.assign(e, { fingerprint: `1${e[id]}`, workspaceId: "3" });
  const gtm = {
    base,
    draft,
    workspaces: [{ accountId: "6000000001", containerId: "70000001", workspaceId: "3", name: "Checkout", fingerprint: "900" }, { accountId: "6000000001", containerId: "70000001", workspaceId: "4", name: "Default Workspace", fingerprint: "901" }],
    features: { supportTemplates: true, supportZones: true },
    changes: [], conflicts: [], sync: { syncStatus: {} },
    answer: undefined, // (method, path) => { status, body } | text, or throws, in place of the real answer
  };
  edit(gtm);
  return gtm;
}
const by = (gtm, kind, id) => gtm.draft[kind].find((e) => e[`${kind}Id`] === id);

function reply(gtm, method, path, query, body) {
  if (path.endsWith("containers:lookup")) return { path: PATH };
  if (path === PATH) return { features: gtm.features };
  if (path.endsWith("version_headers:latest")) return { containerVersionId: gtm.latest ?? "7" };
  if (path.includes("/versions/")) return { ...gtm.base, containerVersionId: path.split("/").at(-1) };
  if (path.endsWith("/workspaces")) return method === "GET" ? { workspace: gtm.workspaces } : { ...body, workspaceId: "5" };
  if (path.endsWith("/status")) return { workspaceChange: gtm.changes, mergeConflict: gtm.conflicts };
  if (path.endsWith(":sync")) return gtm.sync;
  if (path === WS) return { ...body, fingerprint: "902" };
  const [, list, id, revert] = /\/workspaces\/\d+\/(\w+)(?:\/(\d+)(:revert)?)?$/.exec(path);
  if (list === "built_in_variables") return { builtInVariable: method === "GET" ? gtm.draft.builtInVariable : query.getAll("type").map((type) => ({ type, name: type })) };
  const key = LISTS[list];
  if (revert) return { [key]: gtm.base[key].find((e) => e[`${key}Id`] === id) };
  if (method === "GET" && !id) return { [list === "templates" ? "template" : key]: gtm.draft[key] };
  if (method === "GET") return by(gtm, key, id);
  if (method === "DELETE") return undefined;
  return { ...body, [`${key}Id`]: id ?? "99", fingerprint: "2000" };
}

async function run(argv, { gtm = tagManager(), env = { GTM_CONFIG_DIR: "/nonexistent" } } = {}) {
  let out = "";
  const calls = [];
  const scopes = [];
  const fetchImpl = async (url, { method, body, headers }) => {
    const u = new URL(url);
    const known = DISCOVERY.find((m) => m.method === method && m.path.test(u.pathname));
    assert.ok(known, `${method} ${u.pathname} is not in the discovery document`);
    for (const k of u.searchParams.keys()) assert.ok(known.query.includes(k), `${k} is no parameter of ${method} ${u.pathname}`);
    assert.equal(headers["Content-Type"], body && "application/json");
    const path = u.pathname.replace("/tagmanager/v2/", "");
    const sent = body && JSON.parse(body);
    calls.push({ method, path, query: Object.fromEntries(u.searchParams), types: u.searchParams.getAll("type"), body: sent });
    const { status = 200, body: data, text } = gtm.answer?.(method, path) || { body: reply(gtm, method, path, u.searchParams, sent) };
    return { ok: status < 400, status, headers: new Map(), text: async () => text ?? (data === undefined ? "" : JSON.stringify(data)) };
  };
  let clock = 0;
  process.exitCode = 0;
  await main({ argv, env, fetchImpl, getAuthHeaders: async (_env, write) => (scopes.push(!!write), { authorization: "Bearer tok" }), now: () => clock, sleep: async (ms) => void (clock += ms), stdout: { write: (s) => (out += s) } });
  const code = process.exitCode;
  process.exitCode = 0;
  return { out, code, calls, scopes, writes: calls.filter((c) => c.method !== "GET") };
}
const at = [PATH, "--workspace", "Checkout"];
const dry = async (argv, options) => {
  const r = await run([...argv, "--dry-run", "--json"], options);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.writes, []);
  return JSON.parse(r.out);
};
const printed = async (argv, options) => JSON.parse((await run([...argv, "--dry-run", "--json"], options)).out).fingerprint ?? "none was printed";
const confirmed = (argv, fingerprint, options) => run([...argv, "--yes", "--fingerprint", fingerprint], options);
// as a person would: the dry-run first, then the same command with its fingerprint
const send = async (argv, options) => confirmed(argv, await printed(argv, options), options);
const signedIn = (t, credentials) => {
  const dir = mkdtempSync(join(tmpdir(), "gtm-axi-"));
  t.after(() => rmSync(dir, { recursive: true }));
  if (credentials) writeFileSync(join(dir, "credentials.json"), JSON.stringify(credentials));
  return { GTM_CONFIG_DIR: dir };
};

const WRITES = [
  ["tag", "create", ...at, "--body", '{"name":"N","type":"img"}'],
  ["tag", "update", PATH, "12", "--workspace", "3", "--param", "eventName=order"],
  ["tag", "delete", PATH, "14", "--workspace", "3"],
  ["tag", "pause", PATH, "14", "--workspace", "3"],
  ["trigger", "update", PATH, "20", "--workspace", "3", "--body", '{"notes":"x"}'],
  ["variable", "update", PATH, "31", "--workspace", "3", "--body", '{"notes":"x"}'],
  ["workspace", "create", PATH, "--name", "New"],
  ["workspace", "rename", ...at, "--name", "New"],
  ["workspace", "sync", ...at],
  ["builtins", "enable", PATH, "clickText", "--workspace", "3"],
];

test("every write needs --yes and its fingerprint, and an entity write --workspace, before any request", async () => {
  for (const argv of WRITES) {
    const name = argv.join(" ");
    const cut = argv.indexOf("--workspace");
    for (const wrong of [argv, [...argv, "--yes"], [...argv, "--fingerprint", "x"], ...(cut < 0 ? [] : [[...argv.toSpliced(cut, 2), "--yes", "--fingerprint", "x"]])]) {
      const r = await run(wrong);
      assert.equal(r.code, 2, wrong.join(" "));
      assert.equal(r.calls.length, 0);
    }
    const r = await send(argv);
    assert.equal(r.code, 0, r.out);
    assert.equal(r.writes.length, 1, name);
    assert.ok(r.writes[0].path.startsWith(`${PATH}/workspaces`));
    assert.deepEqual(r.scopes, [true]);
  }
});

test("a read-only sign-in fails before any request, yet may look at a dry-run; the edit scope passes", async (t) => {
  const env = signedIn(t, { refresh_token: "x", scopes: [READONLY] });
  for (const argv of WRITES) {
    const r = await send(argv, { env });
    assert.equal(r.code, 1);
    assert.equal(r.calls.length, 0);
    assert.match(r.out, /gtm-axi auth login --write/);
    assert.match((await dry(argv, { env })).help.join(), /auth login --write/);
  }
  assert.equal((await send(WRITES[3], { env: signedIn(t, { refresh_token: "x", scopes: [READONLY, EDIT] }) })).code, 0);
  const env2 = { ...env, GTM_OAUTH_TOKEN: join(env.GTM_CONFIG_DIR, "credentials.json") };
  assert.match((await send(WRITES[3], { env: env2 })).out, /GTM_OAUTH_TOKEN comes before/);
});

test("a dry-run asks for the read-only scope; a 403 on a write names Edit access and the scope", async () => {
  assert.deepEqual((await run([...WRITES[3], "--dry-run"])).scopes, [false]);
  const gtm = tagManager((g) => (g.answer = (method) => method !== "GET" && { status: 403, body: { error: { message: "Insufficient Permission" } } }));
  const r = await send(WRITES[3], { gtm });
  assert.equal(r.code, 1);
  assert.match(r.out, /Edit access to the container[\s\S]*service account[\s\S]*auth login --write/);
});

test("auth login --write asks for both scopes and nothing granted before, and saves only what was granted", async (t) => {
  const env = { ...signedIn(t), GTM_CLIENT_ID: "i", GTM_CLIENT_SECRET: "s" };
  const link = await run(["auth", "login", "--manual", "--write"], { env });
  const query = signInLink(link).searchParams;
  assert.deepEqual(query.get("scope").split(" "), [READONLY, EDIT]);
  assert.equal(query.has("include_granted_scopes"), false);
  assert.match(link.out, /auth login --write --code/);
  let scope = READONLY;
  t.mock.method(OAuth2Client.prototype, "getToken", async () => ({ tokens: { refresh_token: "r", scope } }));
  const login = async (...flags) => run(["auth", "login", ...flags, "--code", landing(await run(["auth", "login", ...flags, "--manual"], { env }))], { env });
  const refused = await login("--write");
  assert.equal(refused.code, 1);
  assert.match(refused.out, /did not grant the edit scope/);
  scope = `${EDIT} ${READONLY}`;
  assert.equal((await login("--write")).code, 0);
  assert.match((await run(["auth"], { env })).out, /access: edit/);
  scope = READONLY;
  await login();
  assert.match((await run(["auth"], { env })).out, /access: read-only/);
});

test("--workspace is an exact name or an id; an ambiguous or unknown one is refused", async () => {
  for (const [name, code] of [["Checkout", 0], ["3", 0], ["checkout", 1], ["9", 1]]) assert.equal((await run(["status", PATH, "--workspace", name])).code, code, name);
  const gtm = tagManager((g) => (g.workspaces[1].name = "3"));
  const r = await run(["status", PATH, "--workspace", "3"], { gtm });
  assert.match(r.out, /means 2 workspaces[\s\S]*3: Checkout[\s\S]*4: 3/);
  const twice = tagManager((g) => (by(g, "tag", "14").name = by(g, "tag", "13").name));
  assert.match((await run(["tag", "pause", PATH, by(twice, "tag", "13").name, "--workspace", "3", "--dry-run"], { gtm: twice })).out, /means 2 tags/);
});

test("update: --param and --body merge onto the whole entity, secrets included, and none is printed", async () => {
  const gtm = tagManager();
  const before = structuredClone(by(gtm, "tag", "17"));
  const argv = ["tag", "update", PATH, before.name, "--workspace", "3", "--body", JSON.stringify({ notes: "seen", parameter: [T("extra", "1")] }), "--param", "endpoint=https://new.example.net/?a=b"];
  const plan = await dry(argv, { gtm });
  assert.match(plan.fingerprint, /^[0-9a-f]{16}$/);
  assert.deepEqual(plan.fields.map((f) => f.field).sort(), ["notes", "parameter.endpoint", "parameter.extra"]);
  assert.deepEqual(plan.flagged, ["new script host: new.example.net"]);
  const r = await send(argv, { gtm });
  assert.equal(r.code, 0, r.out);
  const [{ method, path, query, body }] = r.writes;
  assert.deepEqual([method, path, query], ["PUT", `${WS}/tags/17`, { fingerprint: "117" }]);
  assert.equal(body.parameter.find((p) => p.key === "endpoint").value, "https://new.example.net/?a=b");
  const others = (e) => ({ ...e, notes: "", parameter: e.parameter.filter((p) => !["endpoint", "extra"].includes(p.key)) });
  assert.deepEqual(others(body), others(before));
  assert.ok(body.parameter.some((p) => p.value === "FAKE-0nly-f0r-tests"));
  for (const flags of [[], ["--full"], ["--json", "--full"]]) assert.doesNotMatch((await send([...argv, ...flags], { gtm })).out, /FAKE-/);
});

test("update: types are kept, a list or a wrong value is refused, a no-op sends nothing", async () => {
  const update = (...rest) => send(["variable", "update", PATH, "31", "--workspace", "3", ...rest]);
  const typed = async (value) => (await update("--param", value)).writes[0].body.parameter.find((p) => p.key === "dataLayerVersion").type;
  assert.equal(await typed("dataLayerVersion=1"), "integer");
  assert.equal(await typed("dataLayerVersion={{Page Path}}"), "template");
  for (const rest of [["--param", "dataLayerVersion=two"], ["--body", '{"variableId":"30"}'], ["--body", "{"], ["--body", "[]"], ["--body", '{"parameter":[{"key":"a"}]}'], ["--param", "=x"], []]) {
    const r = await update(...rest);
    assert.equal(r.code, 2, rest.join(" "));
    assert.equal(r.writes.length, 0);
  }
  assert.equal((await send(["variable", "update", PATH, "30", "--workspace", "3", "--param", "map=x"])).code, 2);
  const same = await update("--param", "dataLayerVersion=2");
  assert.match(same.out, /nothing was sent/);
  assert.equal(same.writes.length, 0);
});

test("text printed in place of a hidden or cut value is refused before any request", async () => {
  for (const text of [`x${REDACTED}`, "[left out: 120 characters; --full shows it]", "abc... (--full shows all)"]) {
    for (const input of [["--param", `a=${text}`], ["--body", JSON.stringify({ parameter: [{ type: "list", key: "l", list: [T("a", text)] }] })]]) {
      const r = await run(["tag", "update", PATH, "17", "--workspace", "3", ...input, "--dry-run"]);
      assert.equal(r.code, 2);
      assert.equal(r.calls.length, 0);
    }
  }
});

test("a fingerprint that no longer fits is refused; before a delete the item is read once more", async () => {
  const edited = tagManager((g) => [...g.draft.tag, ...g.draft.trigger, ...g.draft.variable, ...g.workspaces].forEach((e) => (e.fingerprint += "0")));
  for (const argv of WRITES) {
    const old = await printed(argv);
    for (const [fingerprint, gtm] of [["555", undefined], ...(/create|enable/.test(argv[1]) ? [] : [[old, edited]])]) {
      const r = await confirmed(argv, fingerprint, { gtm });
      assert.equal(r.code, 1);
      assert.match(r.out, /CHANGED_SINCE/, argv.join(" "));
      assert.equal(r.writes.length, 0);
    }
  }
  const late = tagManager((g) => (g.answer = (method, path) => path.endsWith("/tags/14") && method === "GET" && { body: { name: "x", fingerprint: "556" } }));
  const r = await send(WRITES[2], { gtm: late });
  assert.match(r.out, /CHANGED_SINCE/);
  assert.equal(r.writes.length, 0);
  const fine = await send(WRITES[2]);
  assert.deepEqual(fine.calls.slice(-2).map((c) => `${c.method} ${c.path}`), [`GET ${WS}/tags/14`, `DELETE ${WS}/tags/14`]);
});

test("delete lists what refers to the item, and needs --force then", async () => {
  const cases = [["trigger", "20", "GA4 - purchase"], ["trigger", "21", ""], ["tag", "16", "GA4 - purchase"], ["variable", "30", "GA4 - purchase"]];
  for (const [item, id, user] of cases) {
    const argv = [item, "delete", PATH, id, "--workspace", "3"];
    const plan = await dry(argv);
    assert.ok(Array.isArray(plan.referred_to_by), `${item} ${id}`);
    if (user) assert.ok(plan.referred_to_by.some((u) => u.name === user));
    const refused = await send(argv);
    assert.equal(refused.code, 1);
    assert.match(refused.out, /IN_USE/);
    assert.equal(refused.writes.length, 0);
    assert.equal((await send([...argv, "--force"])).writes.length, 1);
  }
  const zone = tagManager((g) => {
    g.draft.trigger.push({ triggerId: "91", name: "Z", type: "click", fingerprint: "191" });
    g.draft.zone = [{ zoneId: "1", name: "Zone", boundary: { customEvaluationTriggerId: ["91"] } }];
  });
  assert.deepEqual((await dry(["trigger", "delete", PATH, "91", "--workspace", "3"], { gtm: zone })).referred_to_by, [{ item: "zone", id: "1", name: "Zone" }]);
  assert.equal((await dry(WRITES[2])).referred_to_by, "nothing in this draft");
});

test("no write is sent twice after a lost connection or a 5xx, nor reported as done", async () => {
  const failures = [() => { throw new TypeError("fetch failed"); }, () => ({ status: 503, body: {} }), () => ({ text: "<html>" })];
  for (const argv of WRITES) {
    for (const fail of failures) {
      const r = await send(argv, { gtm: tagManager((g) => (g.answer = (method) => method !== "GET" && fail())) });
      assert.equal(r.code, 1);
      assert.equal(r.writes.length, 1, argv.join(" "));
      assert.match(r.out, /may or may not[\s\S]*gtm-axi (status accounts\/\d+\/containers\/\d+ --workspace 3|workspaces accounts)/);
    }
  }
});

test("sync: the dry-run names the newest version; a newer one or another draft item since then refuses the approval", async () => {
  const sync = ["workspace", "sync", ...at];
  const plan = await dry(sync);
  assert.match(plan.would, /version 7\b/);
  const edited = (g) => (g.changes = [{ changeStatus: "updated", tag: by(g, "tag", "12") }]);
  for (const moved of [(g) => (g.latest = "8"), edited]) {
    const r = await confirmed(sync, plan.fingerprint, { gtm: tagManager(moved) });
    assert.deepEqual([r.code, r.writes.length], [1, 0], r.out);
    assert.match(r.out, /CHANGED_SINCE/);
  }
  assert.equal((await confirmed(sync, plan.fingerprint)).code, 0);
});

test("a delete or an undo is approved for the references shown, --force or not", async () => {
  const uses = (g, tagId) => g.draft.tag.push({ tagId, name: `Uses ${tagId}`, type: "html", fingerprint: `1${tagId}`, firingTriggerId: ["95"] });
  const draft = (...tags) => tagManager((g) => {
    const trigger = { triggerId: "95", name: "Added", type: "click", fingerprint: "195" };
    g.draft.trigger.push(trigger);
    g.changes = [{ changeStatus: "added", trigger }];
    tags.forEach((id) => uses(g, id));
  });
  for (const verb of ["delete", "revert"]) {
    const argv = ["trigger", verb, PATH, "95", "--workspace", "3", "--force"];
    const fingerprint = await printed(argv, { gtm: draft("90") });
    const r = await confirmed(argv, fingerprint, { gtm: draft("90", "92") });
    assert.deepEqual([r.code, r.writes.length], [1, 0], r.out);
    assert.match(r.out, /CHANGED_SINCE/);
    assert.equal((await confirmed(argv, fingerprint, { gtm: draft("90") })).code, 0);
  }
});

test("numbers and booleans in --body are the texts Google returns; true is not false", async () => {
  const stored = (edit) => tagManager((g) => (g.answer = (method) => method !== "GET" && { body: { ...by(g, "tag", "12"), ...edit(by(g, "tag", "12")) } }));
  const parameter = (e, list) => [...e.parameter, ...list];
  const sent = { scheduleEndMs: 1767225600000, parameter: [{ type: "integer", key: "n", value: 5 }, { type: "boolean", key: "b", value: true }] };
  const update = (body, gtm) => send(["tag", "update", PATH, "12", "--workspace", "3", "--body", JSON.stringify(body)], { gtm });
  const r = await update(sent, stored((e) => ({ scheduleEndMs: "1767225600000", parameter: parameter(e, [{ type: "integer", key: "n", value: "5" }, { type: "boolean", key: "b", value: "true" }]) })));
  assert.equal(r.code, 0, r.out);
  const other = await update(sent, stored((e) => ({ scheduleEndMs: "1767225600001", parameter: parameter(e, [{ type: "integer", key: "n", value: "6" }, { type: "boolean", key: "b", value: "false" }]) })));
  assert.match(other.out, /parameter\.n, parameter\.b, scheduleEndMs|scheduleEndMs, parameter\.n, parameter\.b/);
  assert.match((await update({ paused: true }, stored(() => ({ paused: false })))).out, /differ: paused[\s\S]*NOT_SAVED/);
});

test("create: a default that was asked for by name is checked, one Google adds is not", async () => {
  const create = (body, extra) => send(["tag", "create", ...at, "--body", JSON.stringify({ name: "N", type: "img", ...body })], { gtm: tagManager((g) => (g.answer = (method) => method === "POST" && { body: { tagId: "99", name: "N", type: "img", ...extra } })) });
  for (const [body, extra, field] of [
    [{ paused: false }, { paused: true }, /differ: paused/],
    [{ consentSettings: { consentStatus: "notSet" } }, { consentSettings: { consentStatus: "needed" } }, /differ: consentSettings\.consentStatus/],
    [{ firingTriggerId: [] }, { firingTriggerId: ["2147479553"] }, /differ: firingTriggerId/],
  ]) {
    const r = await create(body, extra);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, field);
    assert.match(r.out, /NOT_SAVED/);
    assert.equal((await create(body, {})).code, 0); // the API leaves defaults out
    assert.equal((await create({}, extra)).code, 0);
  }
  const added = { parameter: [T("added", "x"), T("a", "1")] };
  assert.equal((await create({ parameter: [T("a", "1")] }, added)).code, 0);
});

test("a quota refusal is waited out, but not before a delete or a sync", async () => {
  let n = 0;
  const gtm = () => tagManager((g) => ((n = 0), (g.answer = (method) => method !== "GET" && n++ < 1 && { status: 429, body: {} })));
  assert.equal((await send(WRITES[3], { gtm: gtm() })).writes.length, 2);
  for (const argv of [WRITES[2], WRITES[8]]) {
    const r = await send(argv, { gtm: gtm() });
    assert.equal(r.writes.length, 1, argv.join(" "));
    assert.match(r.out, /QUOTA_EXCEEDED/);
  }
});

test("an answer that does not confirm the write is no success", async () => {
  const answer = (body) => tagManager((g) => (g.answer = (method) => method !== "GET" && { body }));
  for (const i of [0, 1, 6, 7, 9]) {
    const r = await send(WRITES[i], { gtm: answer({}) });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /OUTCOME_UNKNOWN/);
  }
  const ignored = await send(WRITES[3], { gtm: answer(by(tagManager(), "tag", "14")) });
  assert.equal(ignored.code, 1);
  assert.match(ignored.out, /not as asked[\s\S]*paused[\s\S]*NOT_SAVED/);
});

test("--yes with anything else than the dry-run was given is refused, creates included", async () => {
  const body = (name) => ["--body", JSON.stringify({ name, type: "img" })];
  const update = ["tag", "update", PATH, "12", "--workspace", "3"];
  const gtm = tagManager((g) => (by(g, "tag", "14").fingerprint = by(g, "tag", "13").fingerprint)); // ids alone tell them apart
  for (const [looked, sent] of [
    [[...update, "--param", "eventName=order"], [...update, "--param", "eventName=refund"]],
    [[...update, "--param", "eventName=order"], [...update, "--param", "eventName=order", "--body", '{"notes":"x"}']],
    [[...update, "--body", '{"paused":true}'], ["tag", "pause", PATH, "12", "--workspace", "3"]],
    [["tag", "pause", PATH, "14", "--workspace", "3"], ["tag", "pause", PATH, "13", "--workspace", "3"]],
    [["tag", "pause", PATH, "14", "--workspace", "3"], ["tag", "delete", PATH, "14", "--workspace", "3"]],
    [["tag", "pause", PATH, "14", "--workspace", "3"], ["tag", "pause", PATH, "14", "--workspace", "4"]],
    [["tag", "create", ...at, ...body("A")], ["tag", "create", ...at, ...body("B")]],
    [["workspace", "create", PATH, "--name", "A"], ["workspace", "create", PATH, "--name", "B"]],
    [["workspace", "rename", ...at, "--name", "A"], ["workspace", "rename", ...at, "--name", "B"]],
    [["workspace", "rename", ...at, "--name", "A"], ["workspace", "sync", ...at]],
    [["builtins", "enable", PATH, "clickText", "--workspace", "3"], ["builtins", "enable", PATH, "clickText", "clickUrl", "--workspace", "3"]],
  ]) {
    const r = await confirmed(sent, await printed(looked, { gtm }), { gtm });
    assert.deepEqual([r.code, r.writes.length], [1, 0], sent.join(" "));
    assert.match(r.out, /CHANGED_SINCE/, r.out);
  }
  // the same change in other words is the same change
  const fingerprint = await printed([...update, "--param", "eventName=order"]);
  assert.equal((await confirmed(["tag", "update", PATH, "GA4 - purchase", "--workspace", "Checkout", "--param", "eventName=order"], fingerprint)).code, 0);
});

test("what Google stored otherwise than asked exits 1 and names the fields; what it only added to a new item does not", async () => {
  const storing = (edit) => tagManager((g) => (g.answer = (method, path) => {
    if (method === "GET") return undefined;
    const e = path.endsWith(":revert") ? { tag: structuredClone(by(g, "tag", "12")) } : path.includes("/tags") ? { tagId: "12", ...structuredClone(by(g, "tag", "12")) } : { ...g.workspaces[0] };
    edit(e.tag ?? e);
    return { body: e };
  }));
  const changed = (g) => ((g.changes = [{ changeStatus: "updated", tag: { ...by(g, "tag", "12"), notes: "mine" } }]), g);
  for (const [argv, gtm, fields] of [
    [["tag", "update", PATH, "12", "--workspace", "3", "--param", "eventName=order"], storing((e) => (e.paused = true)), /parameter\.eventName, paused/],
    [["tag", "create", ...at, "--body", '{"name":"N","type":"img"}'], storing((e) => (e.type = "img")), /name/],
    [["tag", "revert", PATH, "12", "--workspace", "3"], changed(storing((e) => (e.notes = "theirs"))), /notes/],
    [["workspace", "rename", ...at, "--name", "New"], storing((e) => (e.description = "x")), /name[\s\S]*description/],
    [["workspace", "create", PATH, "--name", "New"], storing(() => {}), /name/],
  ]) {
    const r = await send(argv, { gtm });
    assert.deepEqual([r.code, r.writes.length], [1, 1], r.out);
    assert.match(r.out, /not as asked[\s\S]*NOT_SAVED/);
    assert.match(r.out, fields);
  }
  const more = tagManager((g) => (g.answer = (method) => method === "POST" && { body: { tagId: "99", name: "N", type: "img", tagFiringOption: "oncePerEvent" } }));
  assert.equal((await send(["tag", "create", ...at, "--body", '{"name":"N","type":"img"}'], { gtm: more })).code, 0);
});

test("create sends a new item without the ids of a copied one", async () => {
  const body = { ...by(tagManager(), "tag", "15"), name: "Copy", path: "accounts/1/x" };
  const argv = ["tag", "create", ...at, "--body", JSON.stringify(body), "--param", "supportDocumentWrite=true"];
  const plan = await dry(argv);
  assert.equal(plan.fields.find((f) => f.field === "name").before, null);
  assert.ok(plan.flagged.includes("custom HTML") && plan.flagged.some((f) => f.startsWith("new script host: ")));
  const [{ path, body: sent }] = (await send(argv)).writes;
  assert.equal(path, `${WS}/tags`);
  for (const key of ["tagId", "path", "fingerprint", "workspaceId"]) assert.ok(!(key in sent));
  assert.equal((await run(["tag", "create", ...at, "--body", '{"name":"x"}', "--dry-run"])).code, 2);
});

test("pause and unpause change that field only", async () => {
  const gtm = tagManager((g) => (by(g, "tag", "13").paused = true));
  const off = (await send(["tag", "unpause", PATH, "13", "--workspace", "3"], { gtm })).writes[0].body;
  assert.deepEqual(off, { ...by(gtm, "tag", "13"), paused: false });
  assert.match((await send(["tag", "pause", PATH, "13", "--workspace", "3"], { gtm })).out, /nothing was sent/);
  assert.equal((await run(["trigger", "pause", PATH, "20", "--workspace", "3", "--dry-run"])).code, 2);
});

test("dry-run flags custom JavaScript, all-pages triggers, new hosts and consent, and only new hosts", async () => {
  const flags = async (item, id, body) => (await dry([item, "update", PATH, id, "--workspace", "3", "--body", JSON.stringify(body)])).flagged;
  assert.deepEqual(await flags("variable", "33", { notes: "x" }), ["custom JavaScript"]);
  assert.deepEqual(await flags("tag", "12", { firingTriggerId: ["2147479553"], consentSettings: { consentStatus: "notNeeded" } }), ["fires on all pages: All Pages", "consent settings changed"]);
  assert.deepEqual(await flags("trigger", "20", { type: "pageview", filter: [], customEventFilter: [] }), ["fires on all pages"]);
  assert.deepEqual(await flags("trigger", "20", { filter: [], customEventFilter: [{ type: "matchRegex", parameter: [T("arg0", "{{_event}}"), T("arg1", ".*")] }] }), ["fires on all pages"]);
  assert.deepEqual(await flags("trigger", "20", { type: "pageview", customEventFilter: [] }), []); // keeps its filter
  const html = by(tagManager(), "tag", "15").parameter[0].value;
  assert.deepEqual(await flags("tag", "15", { parameter: [T("html", `${html}<script src=//CDN.example.org/a.js></script><script>u='https:\\/\\/{{My Host}}/x'</script>`)] }), ["custom HTML", "new script host: cdn.example.org", "new script host: {{My Host}}"]);
});

test("revert: from the draft's changes; undoing an added item in use needs --force", async () => {
  const gtm = tagManager((g) => {
    const tag = by(g, "tag", "12");
    parameterOf(tag, "eventName").value = "order";
    const trigger = { triggerId: "95", name: "Added", type: "click", fingerprint: "195" };
    g.draft.trigger.push(trigger);
    tag.firingTriggerId.push("95");
    const { fingerprint, ...gone } = g.base.tag.find((e) => e.tagId === "14");
    g.changes = [{ changeStatus: "updated", tag }, { changeStatus: "added", trigger }, { changeStatus: "deleted", tag: gone }];
  });
  const plan = await dry(["tag", "revert", PATH, "12", "--workspace", "3"], { gtm });
  assert.deepEqual(plan.fields.find((f) => f.field === "parameter.eventName"), { field: "parameter.eventName", before: "order", after: "purchase" });
  assert.match(plan.note, /after is the newest saved version.*may put back something else/);
  const r = await send(["tag", "revert", PATH, "12", "--workspace", "3"], { gtm });
  assert.deepEqual([r.writes[0].path, r.writes[0].query], [`${WS}/tags/12:revert`, { fingerprint: "112" }]);
  const added = ["trigger", "revert", PATH, "Added", "--workspace", "3"];
  assert.match((await send(added, { gtm })).out, /IN_USE/);
  assert.match((await send([...added, "--force"], { gtm })).out, /no longer in the draft/);
  const back = await dry(["tag", "revert", PATH, "14", "--workspace", "3"], { gtm });
  assert.deepEqual([back.fields.find((f) => f.field === "name")], [{ field: "name", before: null, after: "Conversion Linker" }]);
  assert.equal((await send(["tag", "revert", PATH, "14", "--workspace", "3"], { gtm })).code, 0);
  assert.equal((await run(["tag", "revert", PATH, "13", "--workspace", "3", "--dry-run"], { gtm })).code, 1);
});

test("revert: an answer without the item is a success only for one added in the draft", async () => {
  const gtm = (changeStatus, id) => tagManager((g) => {
    g.changes = [{ changeStatus, tag: by(g, "tag", id) }];
    if (changeStatus === "added") g.base.tag = g.base.tag.filter((e) => e.tagId !== id);
    g.answer = (method) => method === "POST" && { body: {} };
  });
  const revert = ["tag", "revert", PATH, "14", "--workspace", "3"];
  for (const status of ["updated", "deleted"]) {
    const r = await send(revert, { gtm: gtm(status, "14") });
    assert.equal(r.code, 1, status);
    assert.equal(r.writes.length, 1);
    assert.match(r.out, /OUTCOME_UNKNOWN[\s\S]*gtm-axi status/);
  }
  const added = await send(revert, { gtm: gtm("added", "14") });
  assert.equal(added.code, 0, added.out);
  assert.match(added.out, /no longer in the draft/);
});

test("hosts after white space, plain or escaped, are flagged", async () => {
  const flags = async (html) => (await dry(["tag", "update", PATH, "15", "--workspace", "3", "--param", `html=${html}`])).flagged;
  for (const html of ["<script src= //a.example.org/x>", "<script src=' \n\t//a.example.org/x'>", "<script>u = '\\n\\t//a.example.org/x'</script>", '{"u":"\\\\n \\/\\/a.example.org/x"}', "<script src='\u000b//a.example.org/x'>"]) {
    assert.deepEqual(await flags(html), ["custom HTML", "new script host: a.example.org"], html);
  }
  assert.deepEqual(await flags("<script>a = 1; // b.example.org\n</script>"), ["custom HTML"]);
});

test("status flags the code and new hosts of templates, only when the code is new or changed", async () => {
  const flags = async (edit, changeStatus = "updated") => {
    const gtm = tagManager((g) => {
      const customTemplate = g.draft.customTemplate[0];
      edit(customTemplate);
      g.changes = [{ changeStatus, customTemplate }];
    });
    return JSON.parse((await run(["status", PATH, "--workspace", "3", "--json"], { gtm })).out).rows[0].flagged;
  };
  const code = (t) => (t.templateData += "\ninjectScript('https://t.example.org/a.js');");
  assert.deepEqual(await flags(code), ["custom JavaScript", "new script host: t.example.org"]);
  const added = await flags((t) => (code(t), (t.templateId = "77")), "added");
  assert.ok(added.includes("custom JavaScript") && added.includes("new script host: t.example.org"));
  assert.deepEqual(await flags((t) => (t.name = "Renamed")), []);
  assert.deepEqual(await flags(code, "deleted"), []);
});

test("a value shown without its start cannot be written back", async () => {
  const gtm = tagManager((g) => (parameterOf(by(g, "tag", "17"), "endpoint").value = `https://x.example.net/${"a/".repeat(150)}old`));
  const update = (value) => ["tag", "update", PATH, "17", "--workspace", "3", "--param", `endpoint=${value}`, "--dry-run"];
  const { out } = await run(update(`https://x.example.net/${"a/".repeat(150)}new`), { gtm });
  const [shown] = out.match(/\(--full shows all\) \.\.\.[a/]+old/) ?? assert.fail(out);
  const r = await run(update(shown), { gtm });
  assert.deepEqual([r.code, r.calls.length], [2, 0]);
});

const parameterOf = (e, key) => e.parameter.find((p) => p.key === key);

test("status: the whole draft with fields, flags, conflicts and link; secrets hidden", async () => {
  const gtm = tagManager((g) => {
    const tag = by(g, "tag", "17");
    parameterOf(tag, "api_secret").value = "FAKE-new-secret";
    tag.consentSettings = { consentStatus: "needed" };
    g.changes = [{ changeStatus: "updated", tag }, { changeStatus: "added", variable: { variableId: "80", name: "JS", type: "jsm", parameter: [T("javascript", "function(){return 1}")] } }, { changeStatus: "deleted", trigger: by(g, "trigger", "20") }, { changeStatus: "none", tag: by(g, "tag", "12") }];
    g.conflicts = [{ entityInWorkspace: { changeStatus: "updated", tag: { ...tag, notes: "mine" } }, entityInBaseVersion: { tag: { ...tag, notes: "theirs" } } }];
    g.workspaces[0].tagManagerUrl = "https://tagmanager.google.com/#/x";
  });
  const r = await run(["status", PATH, "--workspace", "Checkout", "--json"], { gtm });
  assert.doesNotMatch(r.out, /FAKE-/);
  const doc = JSON.parse(r.out);
  assert.equal(doc.link, "https://tagmanager.google.com/#/x");
  assert.deepEqual(doc.rows.map((x) => [x.change, x.item, x.id, x.flagged]), [["changed", "tag", "17", ["consent settings changed"]], ["added", "variable", "80", ["custom JavaScript"]], ["deleted", "trigger", "20", []]]);
  assert.deepEqual(doc.rows[0].fields[0], { field: "parameter.api_secret", before: REDACTED, after: REDACTED });
  assert.deepEqual(doc.conflicts[0].fields, [{ field: "notes", before: "theirs", after: "mine" }]);
  const fresh = await run(["status", PATH, "--workspace", "3"], { gtm: tagManager((g) => (g.answer = (m, path) => path.endsWith(":latest") && { status: 404, body: {} })) });
  assert.equal(fresh.code, 0);
  assert.match(fresh.out, /none saved yet[\s\S]*0 changes in this draft/);
});

test("workspace: create, rename, sync with conflicts or an error, and delete only by link", async () => {
  assert.deepEqual((await send(["workspace", "create", PATH, "--name", "New"])).writes[0].body, { name: "New" });
  assert.equal((await send(["workspace", "create", PATH, "--name", "Checkout"])).code, 1);
  const described = await send(["workspace", "create", PATH, "--name", "New", "--description", "x"]);
  assert.deepEqual([described.code, described.calls.length], [2, 0]);
  assert.deepEqual((await dry(["workspace", "rename", ...at, "--name", "New"])).fields, [{ field: "name", before: "Checkout", after: "New" }]);
  assert.deepEqual((await send(["workspace", "rename", ...at, "--name", "New"])).writes[0].query, { fingerprint: "900" });
  const conflict = tagManager((g) => (g.sync = { mergeConflict: [{ entityInWorkspace: { tag: by(g, "tag", "12") } }] }));
  assert.match((await send(["workspace", "sync", ...at], { gtm: conflict })).out, /with conflicts[\s\S]*GA4 - purchase/);
  const broken = await send(["workspace", "sync", ...at], { gtm: tagManager((g) => (g.sync = { syncStatus: { syncError: true } })) });
  assert.equal(broken.code, 1);
  assert.match(broken.out, /SYNC_FAILED/);
  const gone = await run(["workspace", "delete", ...at, "--yes"]);
  assert.equal(gone.code, 1);
  assert.equal(gone.writes.length, 0);
  assert.match(gone.out, /https:\/\/tagmanager\.google\.com\/#\/container\/accounts\/6000000001\/containers\/70000001\/workspaces\/3/);
});

test("builtins: list, and enable only what is missing", async () => {
  assert.match((await run(["builtins", ...at])).out, /pagePath,Page Path/);
  const r = await send(["builtins", "enable", PATH, "pagePath", "clickText", "clickUrl", "--workspace", "3"]);
  assert.deepEqual(r.writes[0].types, ["clickText", "clickUrl"]);
  assert.match((await send(["builtins", "enable", PATH, "pagePath", "--workspace", "3"])).out, /nothing was sent/);
});

test("there is no command for raw requests or publishing", async () => {
  for (const name of ["raw", "publish", "request"]) assert.match((await run([name])).out, /Unknown command/i);
});
