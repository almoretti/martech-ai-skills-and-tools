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

const FILE = fileURLToPath(new URL("fixtures/web-container-export.json", import.meta.url));
const EXPORT = JSON.parse(readFileSync(FILE, "utf8"));
const LIVE = normalise(EXPORT.containerVersion); // the API's form of the same version
const PATH = "accounts/6000000001/containers/70000001";
const API = "https://tagmanager.googleapis.com/tagmanager/v2/";
const COMMANDS = ["accounts", "containers", "overview", "tags", "tag", "triggers", "variables", "versions", "auth"];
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
async function run(argv, { route = api, status = 200, error = { error: { message: "nope" } }, env = { GTM_CONFIG_DIR: "/nonexistent" }, headers = {}, getAuthHeaders = async () => ({ authorization: "Bearer tok" }) } = {}) {
  let out = "";
  let clock = 0;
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
  for (const argv of [["tags"], ["tags", "G-ABC123"], ["tags", "accounts/1/containers/2/../3"], ["tags", PATH, "stray"], ["tags", PATH, "--version", "live"], ["tags", PATH, "--full"], ["tag", PATH], ["tag", PATH, "GA4", "purchase"], ["containers"], ["containers", "GTM-TEST001"], ["versions", PATH, "--limit", "0"], ["overview", PATH, "--file", FILE], ["overview", "--file", FILE, "--version", "3"], ["overview", "--file", no], ["overview", "--file", fileURLToPath(import.meta.url)], ["accounts", "--json=yes"]]) {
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
  for (const argv of [...READS, ["variables", "--full"], ["triggers", "--full"], ...EXPORT.containerVersion.tag.flatMap((t) => [["tag", t.tagId], ["tag", t.tagId, "--full"]])]) {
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
    ["https://abc@example.com/x", `https://${REDACTED}@example.com/x`],
    ["https://abc:@example.com/x", `https://${REDACTED}:@example.com/x`],
    ["https://user:p@abc@example.com/x", `https://user:${REDACTED}@example.com/x`],
    ["login user:abc@example.com", `login user:${REDACTED}@example.com`],
    ["https://hooks.slack.com/services/T0/B0/abc", `https://hooks.slack.com/services/${REDACTED}`],
  ]) {
    assert.equal(text(before), after);
    assert.equal(text(after), after);
  }
  for (const s of ["https://example.com/?key={{API key}}&a=1", "mailto:someone@example.com", "https://example.com/@someone", "https://example.com:8080/a?monkey=1", "https://hooks.slack.com/services/{{Slack path}}", "a%3D1%26b%3D2"]) assert.equal(text(s), s);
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

test("auth login asks for the read-only scope only and never prints the client secret", async () => {
  const env = { GTM_CONFIG_DIR: "/nonexistent" };
  const m = await run(["auth", "login", "--manual", "--client-id", "my-id", "--client-secret", "my-secret"], { env });
  assert.equal(m.code, 0);
  const url = new URL(m.out.match(/https:\/\/accounts\.google\.com[^"\s]+/)[0]);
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
  for (const name of [...COMMANDS, "GTM_CONTAINER", "GTM_SERVICE_ACCOUNT_KEY"]) assert.ok(top.includes(name), name);
});

test("update prints the repository steps and never asks npm", async (t) => {
  const fetched = t.mock.method(globalThis, "fetch", async () => { throw new Error("no network"); });
  const r = await run(["update"]);
  assert.equal(r.code, 0);
  assert.match(r.out, /`git pull`[\s\S]*CLI\/gtm-axi: `npm install`/);
  assert.equal(fetched.mock.callCount(), 0);
});
