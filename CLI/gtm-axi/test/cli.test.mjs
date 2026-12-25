// Runs the CLI in-process against a mocked Tag Manager API and token: no credentials or network needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../src/cli.js";
import { normalise } from "../src/container.js";
import { createRedactor, REDACTED } from "../src/redact.js";
import { signInLink } from "./sign-in.mjs";

const FILE = fileURLToPath(new URL("fixtures/web-container-export.json", import.meta.url));
const EXPORT = JSON.parse(readFileSync(FILE, "utf8"));
const LIVE = normalise(EXPORT.containerVersion); // the API's form of the same version
const PATH = "accounts/6000000001/containers/70000001";
const API = "https://tagmanager.googleapis.com/tagmanager/v2/";
const COMMANDS = ["accounts", "containers", "overview", "tags", "tag", "triggers", "variables", "versions", "diff", "audit", "workspaces", "workspace", "status", "trigger", "variable", "builtins", "version", "environments", "environment", "preview-link", "auth"];
const READS = [["overview"], ["tags"], ["tag", "17"], ["triggers"], ["variables"], ["versions"]];
const SECRETS = ["FAKE-0nly-f0r-tests", "FAKE-header-9876", "FAKE-c0nstant-value"];

// The GET methods used, copied from Google's discovery document (revision 20261217): flatPath and query parameters.
const DISCOVERY = [
  ["tagmanager/v2/accounts", ["includeGoogleTags", "pageToken"]],
  ["tagmanager/v2/accounts/containers:lookup", ["destinationId", "tagId"]],
  ["tagmanager/v2/accounts/{accountsId}/containers", ["pageToken"]],
  ["tagmanager/v2/accounts/{accountsId}/containers/{containersId}/versions:live", []],
  ["tagmanager/v2/accounts/{accountsId}/containers/{containersId}/versions/{versionsId}", ["containerVersionId"]],
  ["tagmanager/v2/accounts/{accountsId}/containers/{containersId}/version_headers", ["includeDeleted", "pageToken"]],
].map(([path, query]) => ({ path: new RegExp(`^/${path.replace(/\{\w+\}/g, "[^/:]+")}$`), query }));

const api = (url) => {
  if (url.includes("containers:lookup")) return { path: PATH, publicId: "GTM-TEST001" };
  if (url.includes("version_headers")) return { containerVersionHeader: [{ containerVersionId: "7", name: "Seven", numTags: "8" }] };
  if (url.includes("/versions")) return LIVE;
  if (url.endsWith("/containers")) return { container: [LIVE.container] };
  return { account: [{ accountId: "6000000001", name: "Example" }] };
};
const refuse = (code, reason, message = "nope") => ({ error: { code, message, errors: [{ domain: "x", reason, message }] } });

// status: a number or a function of (url, call number); error: the body sent with it. The clock moves only by sleeping.
async function run(argv, { start = 0, route = api, status = 200, error = { error: { message: "nope" } }, env = { GTM_CONFIG_DIR: "/nonexistent" }, headers = {}, getAuthHeaders = async () => ({ authorization: "Bearer tok" }) } = {}) {
  let out = "";
  let clock = start;
  const calls = [];
  const waits = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    calls.push({ url: String(url), at: clock, headers: init.headers });
    assert.equal(init.method, "GET");
    const known = DISCOVERY.find((m) => m.path.test(u.pathname));
    assert.ok(known, `${u.pathname} is not in the discovery document`);
    for (const k of u.searchParams.keys()) assert.ok(known.query.includes(k), `${k} is no parameter of ${u.pathname}`);
    const s = typeof status === "function" ? status(String(url), calls.length) : status;
    return { ok: s < 400, status: s, headers: new Map(Object.entries(headers)), text: async () => JSON.stringify(s < 400 ? route(String(url)) : error) };
  };
  process.exitCode = 0;
  await main({ argv, env, fetchImpl, getAuthHeaders, now: () => clock, sleep: async (ms) => { waits.push(ms / 1000); clock += ms; }, stdout: { write: (s) => (out += s) } });
  const code = process.exitCode;
  process.exitCode = 0;
  return { out, code, calls, waits };
}
const rows = async (argv, options) => JSON.parse((await run([...argv, "--json"], options)).out).rows;

test("reads use the live version; --version reads another; a path needs no lookup", async () => {
  const live = await run(["tags", "gtm-test001"]);
  assert.equal(live.code, 0);
  assert.deepEqual(live.calls.map((c) => c.url), [`${API}accounts/containers:lookup?tagId=GTM-TEST001`, `${API}${PATH}/versions:live`]);
  assert.match(live.out, /from: live version/);
  const other = await run(["tags", PATH, "--version", "5"]);
  assert.deepEqual(other.calls.map((c) => c.url), [`${API}${PATH}/versions/5`]);
  assert.match(other.out, /not necessarily live/);
  const byEnv = await run(["tag", "GA4 - purchase"], { env: { GTM_CONTAINER: PATH } });
  assert.deepEqual(byEnv.calls.map((c) => c.url), [`${API}${PATH}/versions:live`]);
  assert.match(byEnv.out, /name: GA4 - purchase/);
});

test("requests go out 4 seconds apart", async () => {
  const route = (url) => ({ account: [{ accountId: "1", name: "A" }], ...(url.includes("pageToken=c") ? {} : { nextPageToken: url.includes("pageToken=b") ? "c" : "b" }) });
  const r = await run(["accounts"], { route });
  assert.deepEqual(r.calls.map((c) => c.at), [0, 4000, 8000]);
  assert.match(r.out, /count: 3/);
});

test("--file needs no sign-in and no request, and gives what the API gives", async () => {
  const getAuthHeaders = async () => assert.fail("asked for credentials");
  for (const [name, ...rest] of READS) {
    const r = await run([name, ...rest, "--file", FILE], { getAuthHeaders, env: { GTM_CONTAINER: PATH } });
    assert.equal(r.code, 0, r.out);
    assert.equal(r.calls.length, 0);
    if (name !== "versions") assert.equal(r.out.replace("from: export file", "from: live version"), (await run([name, PATH, ...rest])).out);
  }
});

test("--json: rows is an array on every read command, with and without results", async () => {
  for (const argv of [["accounts"], ["containers", "1"], ...READS.map(([n, ...rest]) => [n, PATH, ...rest])]) {
    const doc = JSON.parse((await run([...argv, "--json"])).out);
    assert.ok(Array.isArray(doc.rows) && doc.rows.length > 0, argv[0]);
    assert.equal(doc.count, doc.rows.length);
    assert.equal(doc.more, false);
  }
  for (const argv of [["accounts"], ["containers", "1"], ["tags", PATH], ["triggers", PATH], ["variables", PATH], ["versions", PATH]]) {
    const doc = JSON.parse((await run([...argv, "--json"], { route: () => ({}) })).out);
    assert.deepEqual(doc.rows, [], argv[0]);
    assert.match(doc.message, /^0 /);
  }
  const bad = await run(["tag", PATH, "nope", "--json"]);
  assert.equal(JSON.parse(bad.out).code, "NOT_FOUND");
  assert.equal(bad.code, 1);
});

test("wrong arguments exit 2 before any request", async () => {
  const no = join(tmpdir(), "gtm-axi-no-such-file.json");
  for (const argv of [["tags"], ["tags", "G-ABC123"], ["tags", "accounts/1/containers/2/../3"], ["tags", PATH, "stray"], ["tags", PATH, "--version", "live"], ["tags", PATH, "--full"], ["tag", PATH], ["tag", PATH, "GA4", "purchase"], ["containers"], ["containers", "GTM-TEST001"], ["versions", PATH, "--limit", "0"], ["diff", PATH, "live"], ["diff", PATH, "1", "2", "3"], ["diff", "--file", FILE], ["diff", "--to-file", FILE], ["diff", PATH, "--file", FILE, "--to-file", FILE], ["overview", PATH, "--file", FILE], ["overview", "--file", FILE, "--version", "3"], ["overview", "--file", no], ["overview", "--file", fileURLToPath(import.meta.url)], ["accounts", "--json=yes"]]) {
    const r = await run(argv);
    assert.equal(r.code, 2, argv.join(" "));
    assert.equal(r.calls.length, 0);
  }
});

test("a file that does not parse is not quoted in the error", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gtm-axi-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, "export.json");
  writeFileSync(file, `{"x": hunter2hunter2}`);
  const r = await run(["tags", "--file", file]);
  assert.match(r.out, /is not valid JSON/);
  assert.doesNotMatch(r.out, /hunter2/);
});

test("tag: triggers, exceptions, setup, consent and variables come back by name", async () => {
  const [purchase] = await rows(["tag", "GA4 - purchase", "--file", FILE]);
  assert.deepEqual(purchase.triggers.map((x) => [x.name, x.conditions]), [["CE - purchase", ["{{_event}} equals purchase", "{{Page Path}} contains /checkout/"]]]);
  assert.deepEqual(purchase.exceptions.map((x) => [x.name, x.conditions[1]]), [["Exception - internal traffic", "{{Cookie - traffic type}} equals internal (any case)"]]);
  assert.deepEqual(purchase.setup, [{ id: "16", name: "HTML - prepare order data", only_on_success: true }]);
  assert.deepEqual(purchase.variables, [
    { name: "GA4 Measurement ID", id: "30", kind: "Lookup table" },
    { name: "DLV - ecommerce.value", id: "31", kind: "Data layer variable" },
    { name: "JS - order id", id: "33", kind: "Custom JavaScript" },
    { name: "Page Path", id: "", kind: "Built-in" },
  ]);
  const [ads] = await rows(["tag", "13", "--file", FILE]);
  assert.deepEqual(ads.consent, { status: "needed", types: ["ad_storage", "ad_user_data"] });
  const [survey] = await rows(["tag", "15", "--file", FILE]);
  assert.deepEqual(survey.triggers[0].group_of, ["Scroll 50 percent", "Timer 30 seconds"]);
});

test("built-in triggers have names; a missing trigger, tag or variable is said to be not found", async () => {
  const names = Object.fromEntries((await rows(["tags", "--file", FILE])).map((t) => [t.id, t.triggers]));
  assert.deepEqual([names[10], names[11], names[14]], [["Consent Initialization - All Pages"], ["Initialization - All Pages"], ["All Pages"]]);
  const route = () => ({ tag: [{ tagId: "1", name: "Lost", type: "html", firingTriggerId: ["9", "2147479999"], teardownTag: [{ tagName: "Gone" }], parameter: [{ type: "template", key: "html", value: "{{Nothing}}" }] }] });
  const [lost] = await rows(["tag", PATH, "lost"], { route });
  assert.deepEqual(lost.triggers.map((x) => x.name), ["not found (9)", "built-in trigger 2147479999"]);
  assert.equal(lost.teardown[0].id, "not found");
  assert.equal(lost.variables[0].kind, "not found");
});

test("tag: an unknown name suggests near ones, a name used twice asks for the id", async () => {
  const near = await run(["tag", "purchase", "--file", FILE]);
  assert.equal(near.code, 1);
  assert.match(near.out, /12: GA4 - purchase/);
  const twice = await run(["tag", PATH, "Same"], { route: () => ({ tag: [{ tagId: "1", name: "Same" }, { tagId: "2", name: "Same" }] }) });
  assert.match(twice.out, /2 tags are named `Same`[\s\S]*1: Same[\s\S]*2: Same/);
});

test("overview counts server clients and transformations", async () => {
  const route = () => ({ container: { usageContext: ["server"] }, client: [{}, {}], transformation: [{}] });
  const { out } = await run(["overview", PATH], { route });
  assert.match(out, /server clients,2\n\s+server transformations,1/);
});

test("versions: all pages are read, newest first, and a cut list says so", async () => {
  const route = (url) => (url.includes("pageToken") ? { containerVersionHeader: [{ containerVersionId: "10", name: "Ten" }] } : { containerVersionHeader: [{ containerVersionId: "9", name: "Nine" }, { containerVersionId: "2" }], nextPageToken: "n" });
  assert.deepEqual((await rows(["versions", PATH], { route })).map((v) => v.version), ["10", "9", "2"]);
  const cut = await run(["versions", PATH, "--limit", "1"], { route });
  assert.match(cut.out, /count: "?1 of 3, newest first/);
  assert.equal(JSON.parse((await run(["versions", PATH, "--limit", "1", "--json"], { route })).out).more, true);
});

test("a container that was never published, and a version that does not exist, are not found", async () => {
  for (const [flags, text] of [[[], /no live version/], [["--version", "9"], /no version 9/]]) {
    const r = await run(["tags", PATH, ...flags], { status: 404 });
    assert.equal(r.code, 1);
    assert.match(r.out, text);
    assert.match(r.out, /gtm-axi versions/);
  }
});

test("a quota 403 is retried for longer than the quota's 100 seconds, then named as quota", async () => {
  const newer = { error: { message: "Quota exceeded", status: "RESOURCE_EXHAUSTED", details: [{ reason: "RATE_LIMIT_EXCEEDED" }] } };
  for (const [status, error] of [[403, refuse(403, "rateLimitExceeded")], [403, refuse(403, "userRateLimitExceeded")], [403, refuse(403, "quotaExceeded")], [403, newer], [429, newer]]) {
    const back = await run(["tags", PATH], { status: (u, n) => (n < 3 ? status : 200), error });
    assert.equal(back.code, 0);
    assert.deepEqual(back.waits, [8, 16]);
    const spent = await run(["tags", PATH], { status, error });
    assert.equal(spent.code, 1);
    assert.deepEqual(spent.waits, [8, 16, 32, 64]);
    assert.match(spent.out, /code: QUOTA_EXCEEDED/);
  }
  for (const error of [refuse(403, "dailyLimitExceeded"), refuse(403, "quotaExceeded", "Quota exceeded for limit 'Queries per day'")]) {
    const daily = await run(["tags", PATH], { status: 403, error });
    assert.deepEqual(daily.waits, []);
    assert.match(daily.out, /QUOTA_EXCEEDED/);
    assert.match(daily.out, /midnight/);
  }
});

test("Retry-After lengthens a quota wait, never shortens it, and is capped", async () => {
  const waits = async (after, status = 403) => (await run(["tags", PATH], { status: (u, n) => (n < 3 ? status : 200), error: refuse(status, "rateLimitExceeded"), headers: { "retry-after": after } })).waits;
  assert.deepEqual(await waits("30"), [30, 30]);
  assert.deepEqual(await waits("10"), [10, 16]);
  assert.deepEqual(await waits("1"), [8, 16]);
  assert.deepEqual(await waits("3600"), [64, 64]);
  assert.deepEqual(await waits("3600", 503), [64, 64]);
});

test("an access 403 is not retried and says what to do", async () => {
  const denied = await run(["tags", PATH], { status: 403, error: refuse(403, "insufficientPermissions") });
  assert.equal(denied.code, 1);
  assert.equal(denied.calls.length, 1);
  assert.match(denied.out, /code: HTTP_403/);
  assert.match(denied.out, /gtm-axi accounts/);
  const off = await run(["tags", PATH], { status: 403, error: refuse(403, "accessNotConfigured") });
  assert.equal(off.calls.length, 1);
  assert.match(off.out, /Enable the Tag Manager API/);
});

test("5xx and network failures are retried, then reported", async () => {
  const r = await run(["accounts"], { status: (u, n) => (n < 3 ? 503 : 200) });
  assert.equal(r.code, 0);
  assert.equal(r.calls.length, 3);
  const down = await run(["accounts"], { status: () => { throw new TypeError("fetch failed"); } });
  assert.equal(down.code, 1);
  assert.equal(down.calls.length, 4);
  assert.match(down.out, /could not reach the Tag Manager API: fetch failed/);
});

test("no command prints a secret of the container, in TOON or JSON, with or without --full", async () => {
  for (const argv of [...READS, ["audit"], ["variables", "--full"], ["triggers", "--full"], ...EXPORT.containerVersion.tag.flatMap((t) => [["tag", t.tagId], ["tag", t.tagId, "--full"]])]) {
    for (const json of [[], ["--json"]]) {
      const { out, code } = await run([...argv, "--file", FILE, ...json]);
      assert.equal(code, 0);
      for (const secret of SECRETS) assert.ok(!out.includes(secret), `${argv.join(" ")} shows ${secret}`);
    }
  }
  const [relay] = await rows(["tag", "17", "--file", FILE]);
  assert.equal(relay.parameters.api_secret, REDACTED);
  assert.deepEqual(relay.parameters.headers, [{ name: "X-Relay-Key-Id", value: "relay-one" }, { name: "X-Api-Key", value: REDACTED }]);
  assert.equal(relay.parameters.clientSecret, "{{MP API secret}}"); // a reference is not the secret
});

test("a secret learned from the container is hidden in names, notes and errors too", async () => {
  const route = () => ({ tag: [{ tagId: "1", name: `Relay ${SECRETS[0]}`, type: "x", notes: `uses ${SECRETS[0]}`, parameter: [{ type: "template", key: "api_secret", value: SECRETS[0] }] }] });
  for (const wanted of ["1", "relay"]) {
    const r = await run(["tag", PATH, wanted], { route });
    assert.equal(r.code, wanted === "1" ? 0 : 1);
    assert.match(r.out, /Relay \[REDACTED/);
    assert.ok(!r.out.includes(SECRETS[0]));
  }
  const failed = await run(["tags", PATH], { status: 400, error: refuse(400, "invalid", "bad value api_secret=abc and Authorization: Bearer abcdefgh1234") });
  assert.match(failed.out, /400: bad value api_secret=\[REDACTED/);
  assert.doesNotMatch(failed.out, /=abc|abcdefgh1234/);
  const auth = await run(["accounts"], { getAuthHeaders: async () => { throw new Error("client_secret=abc refused"); } });
  assert.equal(auth.code, 1);
  assert.doesNotMatch(auth.out, /=abc/);
});

test("a secret learned from an export is hidden in the notes and names of that export", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gtm-axi-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, "export.json");
  const parameter = [{ type: "TEMPLATE", key: "api_secret", value: SECRETS[0] }];
  writeFileSync(file, JSON.stringify({ containerVersion: { tag: [{ tagId: "1", name: `Relay ${SECRETS[0]}`, type: "x", notes: `uses ${SECRETS[0]}`, parameter }] } }));
  for (const wanted of ["1", "relay"]) {
    const { out } = await run(["tag", wanted, "--file", file]);
    assert.match(out, /Relay \[REDACTED/);
    assert.ok(!out.includes(SECRETS[0]));
  }
});

test("the home view hides secrets in the error it shows", async () => {
  const { out } = await run([], { status: 400, error: refuse(400, "invalid", "bad value api_secret=abc") });
  assert.match(out, /bad value api_secret=\[REDACTED/);
  assert.doesNotMatch(out, /=abc/);
});

const T = (key, value) => ({ type: "template", key, value });
const clean = (view, options) => createRedactor().clean(view, options);

test("redaction: by key at any depth, and inherited by everything under it", () => {
  const map = (...m) => ({ type: "map", map: m });
  const out = clean({ parameter: [{ type: "list", key: "rows", list: [map(T("label", "a"), { type: "map", key: "inner", map: [T("accessToken", "short")] })] }, { type: "list", key: "apiKeys", list: [{ type: "template", value: "one" }, { type: "integer", value: "1234" }] }] });
  const [rowsOut, keys] = out.parameter;
  assert.equal(rowsOut.list[0].map[0].value, "a");
  assert.equal(rowsOut.list[0].map[1].map[0].value, REDACTED);
  assert.deepEqual(keys.list.map((x) => x.value), [REDACTED, REDACTED]);
  assert.deepEqual(clean({ password: "x", nested: { privateKey: { a: ["y", 5, true] } } }), { password: REDACTED, nested: { privateKey: { a: [REDACTED, REDACTED, true] } } });
});

test("redaction: by the name beside the value, in rows, conditions, separate parameters and plain objects", () => {
  const values = (list) => clean({ parameter: [{ type: "list", key: "t", list: [{ type: "map", map: list }] }] }).parameter[0].list[0].map.map((p) => p.value);
  assert.deepEqual(values([T("parameter", "api_secret"), T("parameterValue", "x")]), ["api_secret", REDACTED]);
  assert.deepEqual(values([T("name", "currency"), T("value", "EUR")]), ["currency", "EUR"]);
  const condition = clean({ conditions: [{ type: "equals", parameter: [T("arg0", "{{Cookie - debug token}}"), T("arg1", "x1"), { type: "boolean", key: "negate", value: "true" }] }] });
  assert.deepEqual(condition.conditions[0].parameter.map((p) => p.value), ["{{Cookie - debug token}}", REDACTED, "true"]);
  const apart = clean({ parameter: [T("headerName", "X-Api-Key"), T("headerValue", "x"), T("eventName", "purchase")] });
  assert.deepEqual(apart.parameter.map((p) => p.value), ["X-Api-Key", REDACTED, "purchase"]);
  assert.deepEqual(clean({ name: "api_secret", value: "x" }), { name: "api_secret", value: REDACTED });
});

test("redaction: by entity name, keeping references and where the value comes from", () => {
  const entity = clean({ name: "CRM password", type: "smm", parameter: [T("input", "{{Page Path}}"), T("name", "crm.login"), T("defaultValue", "x"), T("other", "{{Ref}}")] });
  assert.deepEqual(entity.parameter.map((p) => p.value), ["{{Page Path}}", "crm.login", REDACTED, "{{Ref}}"]);
  const trigger = clean({ name: "Token refreshed", customEventFilter: [{ type: "equals", parameter: [T("arg0", "{{_event}}"), T("arg1", "refresh")] }], filter: [{ type: "equals", parameter: [T("arg0", "{{Page Path}}"), T("arg1", "x")] }] });
  assert.equal(trigger.customEventFilter[0].parameter[1].value, "refresh");
  assert.equal(trigger.filter[0].parameter[1].value, REDACTED);
});

test("redaction: an environment's authorizationCode, always", () => {
  const out = clean({ environment: [{ name: "QA", authorizationCode: "a", url: "https://example.com/?gtm_auth=Zz&gtm_preview=env-3" }] }, { bodies: true });
  assert.equal(out.environment[0].authorizationCode, REDACTED);
  assert.equal(out.environment[0].url, `https://example.com/?gtm_auth=${REDACTED}&gtm_preview=env-3`);
});

test("redaction: values that look like secrets, wherever they are", () => {
  const { text } = createRedactor();
  // built here so that no scanner takes the test for a leak
  const a = "a1B2c3D4e5".repeat(4);
  for (const secret of [`AIza${a}`, `ya29.${a}`, `1//${a}`, `GOCSPX-${a}`, `EAA${a}`, `sk_live_${a}`, `whsec_${a}`, `sk-${a}`, `AKIA${"A1".repeat(8)}`, `ghp_${a}`, `xoxb-${a}`, `shpat_${a}`, `SG.${a}.${a}`, `pat-eu1-${a}`, `eyJ${a}.eyJ${a}.${a}`, `-----BEGIN PRIVATE KEY-----\n${a}`]) {
    assert.equal(text(`before ${secret}`), `before ${REDACTED}`);
  }
  assert.equal(text(`https://user:${a}@example.com`), `https://user:${REDACTED}@example.com`);
  for (const code of [`var apiSecret = "abc";`, `{"client_secret":"abc"}`, `{\\"client_secret\\":\\"abc\\"}`, `x.setRequestHeader('X-Api-Key', 'abc')`, `?a=1&api_secret=abc&b=2`, `API key: abc123`]) {
    const out = text(code);
    assert.ok(out.includes(REDACTED) && !out.includes("abc"), out);
  }
});

test("redaction: names that count as secret", () => {
  for (const name of ["pass", "smtpPass", "consumerKey", "consumerSecret"]) assert.deepEqual(clean({ [name]: "x" }), { [name]: REDACTED });
  for (const name of ["bypass", "passengers", "enableUrlPassthrough", "consumer"]) assert.deepEqual(clean({ [name]: "x" }), { [name]: "x" });
});

test("redaction: inside a string that is JSON, which stays JSON", () => {
  const { text } = createRedactor();
  for (const [before, after] of [
    [{ name: "api_secret", value: "abc" }, { name: "api_secret", value: REDACTED }],
    [{ apiKeys: ["abc", 5], n: 1 }, { apiKeys: [REDACTED, REDACTED], n: 1 }],
    [{ token: { value: "abc" } }, { token: { value: REDACTED } }],
    [[["api_secret", "abc"], ["currency", "EUR"]], [["api_secret", REDACTED], ["currency", "EUR"]]],
    [{ config: JSON.stringify({ password: "abc" }) }, { config: JSON.stringify({ password: REDACTED }) }],
  ]) {
    assert.deepEqual(JSON.parse(text(JSON.stringify(before))), after);
    assert.deepEqual(JSON.parse(JSON.parse(text(JSON.stringify(JSON.stringify(before))))), after);
  }
  for (const s of ['{ "currency": "EUR",  "id": 12345678901234567890 }', '{"token":"{{API token}}"}', '{"names":["Purchase","All Pages"]}']) assert.equal(text(s), s);
  const r = createRedactor();
  r.learn({ parameter: [T("config", '{"apiKeys":["abc-12345"]}')] });
  assert.equal(r.text("uses abc-12345"), `uses ${REDACTED}`);
});

test("redaction: in JSON-like text inside other text", () => {
  const { text } = createRedactor();
  for (const s of [
    'x = {"name":"api_secret","value":"abc"};',
    'x = {"value":"abc{","name":"api_secret"};',
    "x = {name: 'api_secret', value: 'abc'};",
    'it\'s 5" wide: {"apiKeys":["ok-abc","abc"]}',
    'send({"token":{"value":"abc"}})',
    'send([["api_secret","x-abc","abc"]])',
    'var s = "{\\"name\\":\\"api_secret\\",\\"value\\":\\"abc\\"}";',
    `<div data-x='{"name":"api_secret","value":"abc"}'>`,
    'cut off: {"name":"api_secret","value":"abc',
  ]) {
    const out = text(s);
    assert.ok(out.includes(REDACTED) && !out.includes("abc"), out);
    assert.equal(text(out), out);
  }
  assert.equal(text('x = {"name":"api_secret","value":"abc","id":"7"};'), `x = {"name":"api_secret","value":"${REDACTED}","id":"7"};`);
  for (const s of ['x = {"name":"currency","value":"EUR"};', "x = {name: 'api_secret', value: {{MP API secret 2}}};", 'dataLayer.push({"event":"purchase","items":[{"id":1}]});', 'const token = localStorage.getItem("session");']) assert.equal(text(s), s);
});

test("redaction: rows without keys", () => {
  assert.deepEqual(clean({ rows: [["api_secret", "x", 5], ["currency", "EUR"]] }), { rows: [["api_secret", REDACTED, REDACTED], ["currency", "EUR"]] });
  const cell = (value) => ({ type: "template", value });
  const out = clean({ parameter: [{ type: "list", key: "table", list: [{ type: "list", list: [cell("api_secret"), cell("x")] }, { type: "list", list: [cell("currency"), cell("EUR")] }] }] });
  assert.deepEqual(out.parameter[0].list.map((l) => l.list.map((c) => c.value)), [["api_secret", REDACTED], ["currency", "EUR"]]);
  assert.deepEqual(clean({ triggers: ["Token refreshed", "All Pages"] }), { triggers: ["Token refreshed", "All Pages"] });
});

test("redaction: secrets in URLs", () => {
  const { text } = createRedactor();
  for (const [before, after] of [
    ["https://example.com/a?key=abc&b=2", `https://example.com/a?key=${REDACTED}&b=2`],
    ["https://example.com/a?b=2&sig=abc%26d", `https://example.com/a?b=2&sig=${REDACTED}`],
    ["https://example.com/a?signature=abc#top", `https://example.com/a?signature=${REDACTED}#top`],
    ["https://example.com/?to=https%3A%2F%2Fx.example%2F%3Fa%3D1%26access_token%3Dabc%26b%3D2", `https://example.com/?to=https%3A%2F%2Fx.example%2F%3Fa%3D1%26access_token%3D${REDACTED}%26b%3D2`],
    ["access_token%3Dabc", `access_token%3D${REDACTED}`],
    ["https%3A%2F%2Fx.com%3Fkey%3Dabc12%26b%3D1", `https%3A%2F%2Fx.com%3Fkey%3D${REDACTED}%26b%3D1`],
    ["https%253A%252F%252Fx.com%253Fkey%253Dabc12", `https%253A%252F%252Fx.com%253Fkey%253D${REDACTED}`],
    ["x.com%2F%3Fa%3D1%26sig%3Dabc12", `x.com%2F%3Fa%3D1%26sig%3D${REDACTED}`],
    ["https://abc@example.com/x", `https://${REDACTED}@example.com/x`],
    ["https://abc:@example.com/x", `https://${REDACTED}:@example.com/x`],
    ["https://user:p@abc@example.com/x", `https://user:${REDACTED}@example.com/x`],
    ["login user:abc@example.com", `login user:${REDACTED}@example.com`],
    ["https://hooks.slack.com/services/T0/B0/abc", `https://hooks.slack.com/services/${REDACTED}`],
  ]) {
    assert.equal(text(before), after);
    assert.equal(text(after), after);
  }
  for (const s of ["https://example.com/?key={{API key}}&a=1", "mailto:someone@example.com", "https://example.com/@someone", "https://example.com:8080/a?monkey=1", "https://hooks.slack.com/services/{{Slack path}}", "a%3D1%26b%3D2", "x.com%3Fmonkey%3D12"]) assert.equal(text(s), s);
});

test("redaction: a secret that holds another one is replaced whole", () => {
  const r = createRedactor();
  r.learn({ parameter: [T("api_secret", "abcd1234"), T("token", "abcd1234-tail")] });
  assert.equal(r.text("uses abcd1234-tail"), `uses ${REDACTED}`);
});

test("redaction: a value hidden only for its entity's name is not hidden elsewhere", () => {
  const r = createRedactor();
  const tag = { name: "GA4 - password reset", parameter: [T("conversionLabel", "AbC123dEfG"), T("api_secret", "s3cret-value")] };
  r.learn({ tag: [tag] });
  assert.deepEqual(r.clean(tag).parameter.map((p) => p.value), [REDACTED, REDACTED]);
  assert.equal(r.text("AbC123dEfG s3cret-value"), `AbC123dEfG ${REDACTED}`);
});

test("redaction leaves ordinary text alone", () => {
  for (const s of ["G-ABC123XYZ9", "AW-123456789", "https://example.com/?utm_source=a&id=5", "monkey=1; author: Smith2000", "the token: required", "{{API secret}}", 'token = "{{API secret}}"', "Consent Mode - default", "const token = getToken()"]) {
    assert.equal(createRedactor().text(s), s);
  }
  // an ordinary word under a secret name is hidden there, not everywhere
  const r = createRedactor();
  r.learn({ parameter: [T("token", "purchase")] });
  assert.equal(r.text("GA4 - purchase"), "GA4 - purchase");
});

test("bodies of custom HTML, custom JavaScript and templates are left out unless --full, which warns", async () => {
  for (const [argv, code] of [[["tag", "15"], "survey.example.net"], [["variables"], "String(id)"], [["tag", "17"], "SANDBOXED_JS"]]) {
    const short = (await run([...argv, "--file", FILE])).out;
    assert.ok(!short.includes(code));
    assert.match(short, /left out: \d+ characters; --full shows it/);
    assert.doesNotMatch(short, /warning/);
    const full = (await run([...argv, "--file", FILE, "--full"])).out;
    assert.ok(full.includes(code));
    assert.match(full, /warning: .*untrusted/);
  }
});

test("auth login asks for the read-only scope only and never prints the client secret", async (t) => {
  const env = { GTM_CONFIG_DIR: mkdtempSync(join(tmpdir(), "gtm-axi-")) };
  t.after(() => rmSync(env.GTM_CONFIG_DIR, { recursive: true }));
  const m = await run(["auth", "login", "--manual", "--client-id", "my-id", "--client-secret", "my-secret"], { env });
  assert.equal(m.code, 0);
  const url = signInLink(m);
  assert.equal(url.searchParams.get("scope"), "https://www.googleapis.com/auth/tagmanager.readonly");
  assert.equal(url.searchParams.get("redirect_uri"), "http://127.0.0.1:8765");
  assert.match(m.out, /auth login --client-id <id> --client-secret <secret> --code/);
  assert.doesNotMatch(m.out, /my-secret|REDACTED/);
  const vars = { ...env, GTM_CLIENT_ID: "i", GTM_CLIENT_SECRET: "s" };
  assert.doesNotMatch((await run(["auth", "login", "--manual"], { env: vars })).out, /Repeat both/);
  assert.equal((await run(["auth", "login", "--code", "http://127.0.0.1:8765/?error=access_denied"], { env: vars })).code, 2);
});

test("auth: the first source set wins; a broken saved file is an error, not a silent fall-through", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gtm-axi-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const env = { GTM_CONFIG_DIR: dir };
  assert.match((await run(["auth", "status"], { env })).out, /sign_in: adc/);
  writeFileSync(join(dir, "credentials.json"), JSON.stringify({ refresh_token: "x" }));
  assert.match((await run(["auth"], { env })).out, /oauth-user \(.*credentials\.json/);
  assert.match((await run(["auth"], { env: { ...env, GTM_OAUTH_TOKEN: "/t.json" } })).out, /oauth-user \(\/t\.json/);
  assert.match((await run(["auth"], { env: { ...env, GTM_OAUTH_TOKEN: "/t.json", GTM_SERVICE_ACCOUNT_KEY: "/k.json" } })).out, /service-account \(\/k\.json/);
  writeFileSync(join(dir, "credentials.json"), "{");
  assert.equal((await run(["auth"], { env })).code, 1);
});

test("home shows the sign-in and the accounts, or how to sign in", async () => {
  assert.match((await run([])).out, /sign_in: adc[\s\S]*"6000000001",Example/);
  const { out } = await run([], { status: 401 });
  assert.match(out, /Credentials were rejected: run `gtm-axi auth login` again/);
});

test("--help works for every command without a request, and names every command and variable", async () => {
  for (const name of COMMANDS) {
    const r = await run([name, "--help"]);
    assert.equal(r.code, 0, name);
    assert.equal(r.calls.length, 0);
    assert.match(r.out, new RegExp(`command: ${name}\\ndescription: .+\\nusage: .*gtm-axi ${name}`));
  }
  const top = (await run(["--help"])).out;
  for (const name of [...COMMANDS, "GTM_CONTAINER", "GTM_SERVICE_ACCOUNT_KEY", "GTM_AXI_NO_SANDBOX"]) assert.ok(top.includes(name), name);
});

test("update prints the repository steps and never asks npm", async (t) => {
  const fetched = t.mock.method(globalThis, "fetch", async () => { throw new Error("no network"); });
  const r = await run(["update"]);
  assert.equal(r.code, 0);
  assert.match(r.out, /`git pull`[\s\S]*CLI\/gtm-axi: `npm install`/);
  assert.equal(fetched.mock.callCount(), 0);
});

// ---- diff and audit

const copy = (v) => structuredClone(v);
const byId = (version, kind, id) => version[kind].find((e) => e[`${kind}Id`] === id);
const parameter = (e, key) => e.parameter.find((p) => p.key === key);
// Runs diff between two versions held in the live (API) form.
const compare = async (a, b, ...flags) => {
  const route = (url) => (url.endsWith("/versions/1") ? a : b);
  const r = await run(["diff", PATH, "1", "2", ...flags], { route });
  assert.equal(r.code, 0, r.out);
  return r.out;
};
const changesOf = async (a, b, ...flags) => JSON.parse(await compare(a, b, "--json", ...flags)).rows;
const edited = (edit) => {
  const v = copy(LIVE);
  edit(v);
  return v;
};
const audited = async (version, start = Date.UTC(2026, 11, 1)) => JSON.parse((await run(["audit", PATH, "--json"], { route: () => version, start })).out);
const found = async (version) => (await audited(version)).rows.map((r) => `${r.check}: ${r.name || r.id}`).sort();

test("diff: the live version against the highest version saved before it, said to be possibly never published", async () => {
  const headers = ["9", "3", "7", "5", "10"].map((containerVersionId) => ({ containerVersionId }));
  const route = (url) => (url.includes("version_headers") ? { containerVersionHeader: headers } : { ...LIVE, containerVersionId: url.endsWith("/versions/5") ? "5" : "7" });
  const r = await run(["diff", PATH], { route });
  assert.deepEqual(r.calls.map((c) => c.url.slice(API.length + PATH.length)), ["/versions:live", "/version_headers", "/versions/5"]);
  assert.match(r.out, /status: experimental/);
  assert.match(r.out, /possibly never published/);
  assert.match(r.out, /changes: 0 differences/);
  const given = await run(["diff", PATH, "3"], { route });
  assert.deepEqual(given.calls.map((c) => c.url.slice(API.length + PATH.length)), ["/versions:live", "/versions/3"]);
  assert.doesNotMatch(given.out, /never published/);
  const first = await run(["diff", PATH], { route: (url) => (url.includes("version_headers") ? { containerVersionHeader: [{ containerVersionId: "7" }] } : LIVE) });
  assert.equal(first.code, 1);
  assert.match(first.out, /no version was saved before the live one/);
});

test("diff: metadata, order of ids, conditions and parameters, and empty fields are no change", async () => {
  const before = edited((v) => (byId(v, "tag", "12").firingTriggerId = ["20", "21"]));
  const after = edited((v) => {
    for (const list of ["tag", "trigger", "variable", "customTemplate", "folder", "builtInVariable"]) {
      for (const e of v[list]) Object.assign(e, { fingerprint: "1", path: "x/y", tagManagerUrl: "https://example.com", workspaceId: "9" });
      v[list].reverse();
    }
    byId(v, "tag", "12").firingTriggerId = ["21", "20"];
    byId(v, "tag", "13").parameter.reverse();
    byId(v, "tag", "13").consentSettings.consentType.list.reverse();
    parameter(byId(v, "trigger", "23"), "triggerIds").list.reverse();
    byId(v, "trigger", "20").filter[0].parameter.reverse();
    Object.assign(byId(v, "tag", "14"), { paused: false, notes: "", blockingTriggerId: [] });
    delete byId(v, "tag", "14").consentSettings;
    delete byId(v, "tag", "14").monitoringMetadata;
    v.customTemplate[1].galleryReference.signature = "other";
  });
  assert.deepEqual(await changesOf(before, after), []);
});

test("diff: added, removed and changed entities, with the fields that changed", async () => {
  const after = edited((v) => {
    v.tag = v.tag.filter((t) => t.tagId !== "14");
    v.variable.push({ variableId: "40", name: "New", type: "v" });
    v.builtInVariable.push({ type: "clickUrl", name: "Click URL" });
    const t = byId(v, "tag", "12");
    Object.assign(t, { name: "GA4 - order", paused: true, firingTriggerId: ["20", "2147479553"], scheduleEndMs: "1767000000000" });
    parameter(t, "eventName").value = "order";
    t.parameter = t.parameter.filter((p) => p.key !== "getEcommerceDataFrom");
    t.consentSettings.consentStatus = "needed";
    byId(v, "trigger", "20").filter[0].type = "equals";
    byId(v, "variable", "31").formatValue = { convertNullToValue: { type: "template", value: "" } };
    parameter(byId(v, "variable", "32"), "dataLayerVersion").type = "template";
  });
  const all = await changesOf(LIVE, after);
  const of = (change) => all.filter((r) => r.change === change).map((r) => `${r.item} ${r.name}`);
  assert.deepEqual(of("added"), ["variable New", "built-in variable Click URL"]);
  assert.deepEqual(of("removed"), ["tag Conversion Linker"]);
  const fields = Object.fromEntries(all.filter((r) => r.change === "changed").map((r) => [r.id, Object.fromEntries(r.fields.map((f) => [f.field, [f.before, f.after]]))]));
  assert.deepEqual(fields, {
    12: {
      name: ["GA4 - purchase", "GA4 - order"],
      paused: [null, true],
      firingTriggerId: [["CE - purchase (20)"], ["CE - purchase (20)", "All Pages"]],
      scheduleEndMs: [null, "2025-12-29T09:20:00.000Z"],
      "parameter.eventName": ["purchase", "order"],
      "parameter.getEcommerceDataFrom": ["dataLayer", null],
      "consentSettings.consentStatus": [null, "needed"],
    },
    20: { filter: [["{{Page Path}} contains /checkout/"], ["{{Page Path}} equals /checkout/"]] },
    31: { "formatValue.convertNullToValue": [null, ""] },
    32: { "parameter.dataLayerVersion": ['{"type":"integer","key":"dataLayerVersion","value":"2"}', '{"type":"template","key":"dataLayerVersion","value":"2"}'] },
  });
  assert.match(await compare(LIVE, after), /parameter\.eventName,purchase,order/);
});

test("diff: a changed secret is listed by its key with both values hidden", async () => {
  const after = edited((v) => {
    const relay = byId(v, "tag", "17");
    parameter(relay, "api_secret").value = "new-one";
    parameter(relay, "headers").list[1].map[1].value = "new-two";
    byId(v, "variable", "35").parameter[0].value = "new-three";
    // the name sounds secret on one side only
    Object.assign(byId(v, "variable", "31"), { name: "CRM password" });
    parameter(byId(v, "variable", "31"), "dataLayerVersion").value = "1";
    byId(v, "tag", "15").parameter[0].value += "new-code";
  });
  for (const flags of [[], ["--full"], ["--json"], ["--json", "--full"]]) {
    for (const pair of [[LIVE, after], [after, LIVE]]) {
      const out = await compare(...pair, ...flags);
      for (const secret of [...SECRETS, "new-one", "new-two", "new-three"]) assert.ok(!out.includes(secret), `${flags} shows ${secret}`);
      assert.equal(out.includes("new-code"), flags.includes("--full"));
    }
  }
  const all = Object.fromEntries((await changesOf(LIVE, after)).map((r) => [r.id, r.fields]));
  assert.deepEqual(all[17][0], { field: "parameter.api_secret", before: REDACTED, after: REDACTED });
  assert.equal(all[17][1].field, "parameter.headers");
  assert.deepEqual(all[35], [{ field: "parameter.value", before: REDACTED, after: REDACTED }]);
  assert.deepEqual(all[31], [{ field: "name", before: "DLV - ecommerce.value", after: "CRM password" }, { field: "parameter.dataLayerVersion", before: REDACTED, after: REDACTED }]);
  assert.equal(all[15][0].field, "parameter.html");
});

test("diff: a long value is cut to where it starts to differ", async () => {
  const [a, b] = ["old", "new"].map((end) => edited((v) => (byId(v, "tag", "12").notes = `${"x ".repeat(300)}${end}`)));
  const out = await compare(a, b);
  assert.match(out, /x old/);
  assert.match(out, /x new/);
  assert.ok(!out.includes("x ".repeat(50)));
});

test("diff reads two exports without sign-in, and refuses exports of two containers", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gtm-axi-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, "after.json");
  const after = copy(EXPORT);
  after.containerVersion.tag[4].paused = true;
  writeFileSync(file, JSON.stringify(after));
  const r = await run(["diff", "--file", FILE, "--to-file", file, "--json"], { getAuthHeaders: async () => assert.fail("asked for credentials") });
  assert.equal(r.calls.length, 0);
  assert.deepEqual(JSON.parse(r.out).rows, [{ change: "changed", item: "tag", id: "14", name: "Conversion Linker", fields: [{ field: "paused", before: null, after: true }] }]);
  after.containerVersion.containerId = "1";
  writeFileSync(file, JSON.stringify(after));
  assert.match((await run(["diff", "--file", FILE, "--to-file", file])).out, /different containers/);
});

test("audit: a healthy container yields nothing, live or from an export", async () => {
  const live = await audited(LIVE);
  assert.deepEqual(live.rows, []);
  assert.equal(live.consent_not_set, 4);
  assert.match(live.status, /experimental/);
  const file = await run(["audit", "--file", FILE], { getAuthHeaders: async () => assert.fail("asked for credentials") });
  assert.match(file.out, /checks: 0 things to check/);
  assert.match(file.out, /selection only/);
});

test("audit: a container with one of each lists each once", async () => {
  const tag = (tagId, name, rest) => ({ tagId, name, type: "img", firingTriggerId: ["20"], parameter: [T("url", `https://example.com/${tagId}`)], ...rest });
  const broken = edited((v) => {
    v.tag.push(
      tag("101", "Paused", { paused: true, firingTriggerId: [] }),
      tag("102", "Ended", { scheduleEndMs: String(Date.UTC(2026, 0, 1)) }),
      tag("103", "Nothing fires it", { firingTriggerId: undefined }),
      tag("104", "Old analytics", { type: "ua" }),
      tag("105", "Lost trigger", { firingTriggerId: ["900"] }),
      tag("106", "Lost trigger too", { blockingTriggerId: ["900"] }),
      tag("107", "Lost teardown", { teardownTag: [{ tagName: "Gone" }] }),
      tag("108", "Lost variable", { parameter: [T("url", "{{Nowhere}} {{Nowhere}}")] }),
      { ...copy(byId(v, "tag", "13")), tagId: "109", name: "Conversion copy", notes: "a copy" },
      { ...copy(byId(v, "tag", "11")), tagId: "110", name: "Second Google tag", firingTriggerId: ["2147479553"] },
    );
    v.trigger.push({ triggerId: "120", name: "Unused trigger", type: "click" });
    v.variable.push({ variableId: "130", name: "Unused variable", type: "u" });
  });
  const { rows: all } = await audited(broken);
  assert.deepEqual(all.map((r) => `${r.check}: ${r.name || r.id}`).sort(), [
    "Universal Analytics: Old analytics",
    "duplicate: Google Ads - purchase conversion",
    "missing tag: Gone",
    "missing trigger: 900",
    "missing variable: Nowhere",
    "no trigger: Nothing fires it",
    "paused tag: Paused",
    "schedule ended: Ended",
    "shared Google tag id: Google tag - GA4",
    "unused trigger: Unused trigger",
    "unused variable: Unused variable",
  ]);
  const one = (check) => all.find((r) => r.check === check);
  assert.deepEqual(one("missing trigger").related, ["tag Lost trigger (105)", "tag Lost trigger too (106)"]);
  assert.deepEqual(one("duplicate").related, ["tag Conversion copy (109)"]);
  assert.deepEqual(all.filter((r) => r.level === "information").map((r) => r.check), ["shared Google tag id"]);
  assert.doesNotMatch((await run(["audit", PATH], { route: () => broken })).out, /broken/i);
});

test("audit: everything that can refer to a trigger, tag or variable counts", async () => {
  const names = ["In table", "In HTML", "In template", "In gtag", "In format", "In zone", "_Own"];
  const v = edited((x) => {
    x.variable.push(...names.map((name, i) => ({ variableId: `20${i}`, name, type: "k", parameter: [T("name", name)] })));
    parameter(byId(x, "variable", "30"), "map").list[0].map[1].value = "{{In table}}";
    byId(x, "tag", "15").parameter[0].value += "{{In HTML}}{{_Own}}";
    x.customTemplate[0].templateData += "{{In template}} {{not a variable}}";
    x.gtagConfig = [{ gtagConfigId: "1", type: "google", parameter: [T("tagId", "{{In gtag}} {{elsewhere}}")] }];
    byId(x, "variable", "31").formatValue = { convertNullToValue: T(undefined, "{{In format}}") };
    x.trigger.push({ triggerId: "91", name: "Zone trigger", type: "click" });
    x.zone = [{ zoneId: "1", name: "Zone", boundary: { condition: [{ type: "equals", parameter: [T("arg0", "{{In zone}}"), T("arg1", "x")] }], customEvaluationTriggerId: ["91", "2147479553"] } }];
    byId(x, "tag", "14").firingTriggerId = ["2147479999", "2147479000"];
    x.tag.push({ tagId: "92", name: "After", type: "img", parameter: [] });
    byId(x, "tag", "13").teardownTag = [{ tagName: "After" }];
  });
  assert.deepEqual(await found(v), ["missing variable: elsewhere"]);
});

test("audit: missing references in Google tag settings and in typed parameters are found, those that are there are not", async () => {
  const reference = (type, value) => ({ type, key: "x", value });
  const v = (ids) => edited((x) => {
    byId(x, "tag", "15").parameter.push({ type: "list", key: "l", list: ids.map(([type, value]) => reference(type, value)) });
    x.gtagConfig = [{ gtagConfigId: "1", type: "google", parameter: [T("tagId", "{{GA4 Measurement ID}}"), ...ids.map(([type, value]) => reference(type, value))] }];
  });
  const { rows: all } = await audited(v([["triggerReference", "900"], ["tagReference", "901"], ["tagReference", "Gone"]]));
  assert.deepEqual(all.map((r) => [r.check, r.name || r.id, r.related]), [["missing trigger", "900"], ["missing tag", "901"], ["missing tag", "Gone"]].map((r) => [...r, ["tag HTML - feedback survey (15)", "Google tag settings (1)"]]));
  assert.deepEqual(await found(v([["triggerReference", "20"], ["triggerReference", "2147479553"], ["triggerReference", ""], ["triggerReference", "{{Page Path}}"], ["tagReference", "GA4 - purchase"], ["tagReference", ""], ["tagReference", "{{Page Path}}"], ["tagReference"]])), []);
});

test("audit: what the version does not prove is left out", async () => {
  const v = edited((x) => {
    byId(x, "tag", "15").parameter[0].value += "{{#if a}}{{name}}{{/if}}"; // another template language
    byId(x, "tag", "16").parameter[0].value += "{{ Page Path }}{{_unknown}}";
    byId(x, "tag", "10").type = "cvt_GALLERY1"; // its template may go by another id
    byId(x, "tag", "14").scheduleStartMs = "1";
    byId(x, "tag", "14").scheduleEndMs = String(Date.UTC(2027, 0, 1));
    // the same but for the trigger, or the empty text that stands in for null
    x.tag.push({ ...copy(byId(x, "tag", "13")), tagId: "93", name: "Other moment", firingTriggerId: ["23"] });
    x.variable.push({ ...copy(byId(x, "variable", "31")), variableId: "94", name: "Never null", formatValue: { convertNullToValue: { type: "template" } } });
    byId(x, "tag", "93").notes = "{{Mentioned in a note}}";
    parameter(byId(x, "tag", "93"), "conversionValue").value = "{{Never null}}";
  });
  assert.deepEqual(await found(v), []);
});

test("audit: a Google tag id is shared through a constant too, not by a paused tag", async () => {
  const google = (tagId, id, rest) => ({ tagId, name: `Google ${tagId}`, type: "googtag", firingTriggerId: ["20"], parameter: [T("tagId", id)], ...rest });
  const v = edited((x) => {
    x.variable.push({ variableId: "95", name: "Tag token", type: "c", parameter: [T("value", "G-ABC1234567")] });
    x.tag.push(google("96", "{{Tag token}}"), google("97", "G-ABC1234567", { firingTriggerId: ["23"] }), google("98", "G-OTHER12345"), google("99", "G-OTHER12345", { paused: true }));
  });
  assert.deepEqual(await found(v), ["paused tag: Google 99", "shared Google tag id: Google 96"]);
  assert.ok(!(await run(["audit", PATH], { route: () => v })).out.includes("G-ABC1234567"));
});

test("audit refuses containers that are not for the web", async () => {
  const r = await run(["audit", PATH], { route: () => ({ ...LIVE, container: { usageContext: ["server"] } }) });
  assert.equal(r.code, 1);
  assert.match(r.out, /web containers only[\s\S]*UNSUPPORTED/);
});

test("audit: a tag reference is a name, so another tag's id is none", async () => {
  const v = edited((x) => {
    byId(x, "tag", "14").firingTriggerId = [];
    byId(x, "tag", "15").parameter.push({ type: "tagReference", key: "x", value: "14" });
  });
  assert.deepEqual((await found(v)).filter((r) => /tag|no trigger/.test(r)), ["missing tag: 14", "no trigger: Conversion Linker"]);
});

test("diff: a note that says notSet and the strength of a reference count, the consent default does not", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gtm-axi-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const transformation = (isWeakReference) => [{ transformationId: "1", name: "T", type: "tf", parameter: [{ type: "tagReference", key: "tag", value: "A", isWeakReference }] }];
  const files = [[false, {}], [true, { notes: "notSet", consentSettings: { consentStatus: "notSet" } }]].map(([weak, fields], i) => {
    const file = join(dir, `${i}.json`);
    const doc = structuredClone(EXPORT);
    Object.assign(byId(doc.containerVersion, "tag", "14"), { notes: undefined, consentSettings: undefined }, fields);
    doc.containerVersion.transformation = transformation(weak);
    writeFileSync(file, JSON.stringify(doc));
    return file;
  });
  const changed = await rows(["diff", "--file", files[0], "--to-file", files[1]]);
  assert.deepEqual(changed.flatMap((r) => r.fields.map((f) => f.field)).sort(), ["notes", "parameter.tag"]);
});

test("a secret given before the command or as one is not repeated in the error", async () => {
  for (const argv of [["--client-secret=hunter2hunter2", "auth", "login"], ["GOCSPX-exampletoken123"]]) {
    for (const json of [[], ["--json"]]) {
      const r = await run([...argv, ...json]);
      assert.equal(r.code, 2);
      assert.doesNotMatch(r.out, /hunter2|exampletoken/);
    }
  }
});
