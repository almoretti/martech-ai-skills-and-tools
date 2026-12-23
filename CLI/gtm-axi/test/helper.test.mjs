// The test helper in a draft, against a mocked workspace that keeps what it is sent; and which requests of a page may load.
import { test } from "node:test";
import assert from "node:assert/strict";
import { main } from "../src/cli.js";
import { bodies, findHelper, HELPER, REPORT } from "../src/helper-template.js";
import { decide, ownSite, previewAddress } from "../src/traffic.js";
import { fetchWeb, isPrivate } from "../src/web.js";

const PATH = "accounts/6000000001/containers/70000001";
const WS = `${PATH}/workspaces/3`;
const LISTS = { templates: ["customTemplate", "templateId", "template"], triggers: ["trigger", "triggerId"], tags: ["tag", "tagId"], variables: ["variable", "variableId"] };

function draft(edit = () => {}) {
  const gtm = { customTemplate: [], trigger: [], tag: [], variable: [], next: 50, container: { publicId: "GTM-TEST001", usageContext: ["web"], features: { supportTemplates: true } }, answer: undefined };
  edit(gtm);
  return gtm;
}
const place = (gtm, key, body) => {
  const id = String(gtm.next++);
  const e = { ...body, containerId: "70000001", [Object.values(LISTS).find(([k]) => k === key)[1]]: id, fingerprint: `9${id}` };
  gtm[key].push(e);
  return e;
};
const full = (edit = () => {}) => draft((g) => {
  const { templateId } = place(g, "customTemplate", bodies.customTemplate());
  const { triggerId } = place(g, "trigger", bodies.trigger());
  place(g, "tag", bodies.tag({ containerId: "70000001", templateId, triggerId }));
  edit(g);
});

function reply(gtm, method, path, body) {
  if (path === PATH) return gtm.container;
  if (path.endsWith("/workspaces")) return { workspace: [{ accountId: "6000000001", containerId: "70000001", workspaceId: "3", name: "Checkout" }] };
  if (path.endsWith("/status")) return {};
  if (path.endsWith("version_headers:latest")) return { containerVersionId: "7" };
  if (path.includes("/versions/")) return {};
  if (path.endsWith(":create_version")) return { containerVersion: { containerVersionId: "8", name: body.name }, newWorkspacePath: `${PATH}/workspaces/6` };
  const [, list, id] = /\/workspaces\/3\/(\w+)(?:\/(\d+))?$/.exec(path);
  const [key, idKey, name = key] = LISTS[list];
  if (method === "POST") return place(gtm, key, body);
  if (!id) return { [name]: gtm[key] };
  const found = gtm[key].find((e) => e[idKey] === id);
  if (method === "DELETE") gtm[key] = gtm[key].filter((e) => e !== found);
  return method === "DELETE" ? {} : found;
}
async function run(gtm, ...argv) {
  let out = "";
  const writes = [];
  const fetchImpl = async (url, { method, body }) => {
    const path = new URL(url).pathname.replace("/tagmanager/v2/", "");
    const sent = body && JSON.parse(body);
    if (method !== "GET") writes.push({ method, path, body: sent });
    const { status = 200, body: data } = gtm.answer?.(method, path, writes.length) || { body: reply(gtm, method, path, sent) };
    return { ok: status < 400, status: data ? status : 404, headers: new Map(), text: async () => JSON.stringify(data ?? {}) };
  };
  let clock = 0;
  process.exitCode = 0;
  await main({ argv: [...argv, "--json"], env: { GTM_CONFIG_DIR: "/nonexistent" }, fetchImpl, getAuthHeaders: async () => ({}), now: () => clock, sleep: async (ms) => void (clock += ms), stdout: { write: (s) => (out += s) } });
  const code = process.exitCode;
  process.exitCode = 0;
  return { code, doc: JSON.parse(out), out, writes: writes.map((w) => `${w.method} ${w.path.replace(WS, "")}`), sent: writes };
}
const helper = (action, ...flags) => ["test-helper", action, PATH, "--workspace", "Checkout", ...flags];
const empty = (gtm) => ["customTemplate", "trigger", "tag"].every((k) => gtm[k].length === 0);

test("test-helper add: a dry-run sends nothing; --yes makes template, trigger and tag, once", async () => {
  const gtm = draft();
  assert.equal((await run(gtm, ...helper("add"))).code, 2);
  const plan = await run(gtm, ...helper("add", "--dry-run"));
  assert.deepEqual([plan.writes, plan.doc.parts.map((p) => p.item)], [[], ["template", "trigger", "tag"]]);
  const r = await run(gtm, ...helper("add", "--yes"));
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.writes, ["POST /templates", "POST /triggers", "POST /tags"]);
  assert.deepEqual([gtm.tag[0].type, gtm.tag[0].firingTriggerId], ["cvt_70000001_50", ["51"]]);
  assert.equal(findHelper(gtm).fault, undefined);
  assert.deepEqual((await run(gtm, ...helper("add", "--yes"))).writes, []);
});

test("the template asks for three permissions, and for a visitor does nothing", () => {
  const { templateData } = bodies.customTemplate();
  const part = (name) => new RegExp(`___${name}___\\n\\n([\\s\\S]*?)\\n\\n\\n`).exec(templateData)[1];
  assert.deepEqual(JSON.parse(part("WEB_PERMISSIONS")).map((p) => p.instance.key.publicId), ["read_event_metadata", "access_globals", "read_data_layer"]);
  assert.equal(JSON.parse(part("INFO")).type, "TAG");
  const code = new Function("require", "data", part("SANDBOXED_JS_FOR_WEB_TEMPLATE"));
  const tag = (found) => {
    const calls = [];
    let done = 0;
    const api = { callInWindow: (...a) => (calls.push(a), found), copyFromDataLayer: () => "purchase", addEventCallback: (f) => f("GTM-X", { tags: [{ id: "1" }] }) };
    code((name) => api[name], { gtmOnSuccess: () => done++ });
    assert.equal(done, 1);
    return calls;
  };
  assert.deepEqual(tag(undefined), [[REPORT, "purchase"]]);
  assert.deepEqual(tag(4)[1], [REPORT, "purchase", 4, "GTM-X", [{ id: "1" }]]);
});

test("test-helper add that breaks off names what it made; repeating it makes the rest", async () => {
  for (const [status, code] of [[400, "HTTP_400"], [503, "OUTCOME_UNKNOWN"]]) {
    const gtm = draft((g) => (g.answer = (method, _path, n) => method === "POST" && n === 2 && { status, body: { error: { message: "no" } } }));
    const r = await run(gtm, ...helper("add", "--yes"));
    assert.deepEqual([r.code, r.doc.code, r.writes.length], [1, code, 2]);
    assert.match(r.doc.error, /trigger: .*template 50 made/);
    assert.match(r.doc.help.join(), /Repeat the same command/);
    gtm.answer = undefined;
    assert.deepEqual((await run(gtm, ...helper("add", "--yes"))).writes, ["POST /triggers", "POST /tags"]);
    assert.equal(gtm.tag[0].type, "cvt_70000001_50");
  }
});

test("test-helper remove takes its own parts only, tag first; after a break the same command ends it", async () => {
  const gtm = full((g) => {
    place(g, "tag", { name: "GA4", type: "gaawe" });
    place(g, "trigger", { name: "All", type: "customEvent" });
  });
  assert.equal((await run(gtm, ...helper("remove", "--yes"))).code, 2);
  const { doc, writes } = await run(gtm, ...helper("remove", "--dry-run"));
  assert.deepEqual([doc.fingerprint, writes], ["952-951-950", []]);
  assert.equal((await run(gtm, ...helper("remove", "--yes", "--fingerprint", "952-951"))).doc.code, "CHANGED_SINCE");
  gtm.answer = (method, _path, n) => method === "DELETE" && n === 2 && { status: 503, body: {} };
  const send = helper("remove", "--yes", "--fingerprint", doc.fingerprint);
  const broken = await run(gtm, ...send);
  assert.equal(broken.code, 1);
  assert.match(broken.doc.error, /tag 52 deleted/);
  gtm.answer = undefined;
  assert.deepEqual((await run(gtm, ...send)).writes, ["DELETE /triggers/51", "DELETE /templates/50"]);
  assert.deepEqual([gtm.tag.length, gtm.trigger.length, gtm.customTemplate.length], [1, 1, 0]);
  const again = await run(gtm, ...send);
  assert.deepEqual([again.code, again.writes], [0, []]);
});

test("what only has the helper's name is never touched, nor a helper something else uses", async () => {
  const gtm = draft((g) => place(g, "tag", { name: HELPER, type: "html" }));
  assert.equal((await run(gtm, ...helper("add", "--yes"))).doc.code, "ALREADY_EXISTS");
  assert.deepEqual((await run(gtm, ...helper("remove", "--yes", "--fingerprint", "950"))).writes, []);
  assert.equal(gtm.tag.length, 1);
  for (const other of [{ firingTriggerId: ["51"], type: "html" }, { type: "cvt_70000001_50" }]) {
    const used = full((g) => place(g, "tag", { name: "Mine", ...other }));
    const r = await run(used, ...helper("remove", "--yes", "--fingerprint", "952-951-950"));
    assert.deepEqual([r.doc.code, r.writes], ["IN_USE", []]);
    assert.match(r.doc.help.join(), /Mine/);
  }
  assert.equal((await run(draft((g) => (g.container.usageContext = ["server"])), ...helper("add", "--yes"))).doc.code, "UNSUPPORTED");
});

test("status and version create warn while the helper is there, and the version's name says so", async () => {
  const create = ["version", "create", PATH, "--workspace", "3", "--name", "Checkout"];
  for (const [gtm, there] of [[full(), true], [draft(), false]]) {
    assert.equal("test_helper" in (await run(gtm, "status", PATH, "--workspace", "3")).doc, there);
    const { doc } = await run(gtm, ...create, "--dry-run");
    assert.equal("test_helper" in doc, there);
    assert.equal(doc.would.includes(HELPER), there);
    const r = await run(gtm, ...create, "--yes", "--fingerprint", doc.fingerprint);
    assert.equal("test_helper" in r.doc, there);
    assert.equal(r.sent[0].body.name, there ? `Checkout [with ${HELPER}]` : "Checkout");
  }
  const gtm = full();
  await run(gtm, ...helper("remove", "--yes", "--fingerprint", "952-951-950"));
  assert.ok(empty(gtm));
});

test("only GETs a page needs may load; hits and everything that sends data are stubbed", () => {
  const verdict = (url, type = "image", method = "GET", rest = {}) => {
    const d = decide({ url, type, method, ...rest }, { pageHost: "www.example.com", container: "GTM-TEST001" });
    return d.action === "stub" ? d.vendor : d.action;
  };
  for (const [url, type] of [
    ["https://www.example.com/a.png"], ["https://cdn.example.com/a.png"], ["https://example.com/api?x=1", "fetch"], ["https://www.example.com/frame?x=1", "document"], ["https://cdn.example.com/api", "fetch"], ["https://cdn.example.net/frame", "document"], ["https://www.example.com/matomo.js", "script"], ["https://www.example.com/collect", "fetch"], ["https://cdn.example.net/a.js?v=1", "script"], ["https://cdn.example.net/a.css?v=1", "stylesheet"],
    ["https://connect.facebook.net/en_US/fbevents.js", "script"], ["https://www.googletagmanager.com/gtag/js?id=G-1", "script"], ["https://www.googletagmanager.com/gtm.js?id=GTM-OTHER", "script"], ["https://www.clarity.ms/tag/abc", "script"],
  ]) assert.equal(verdict(url, type), "load", url);
  assert.equal(verdict("https://www.googletagmanager.com/gtm.js?id=GTM-TEST001&l=dl", "script"), "swap");
  for (const [vendor, url, type = "image", method] of [
    ["Meta", "https://www.facebook.com/tr/?id=1&ev=PageView"], ["Meta", "https://www.facebook.com/tr/", "ping", "POST"], ["Meta", "https://capi.example.com/tr?id=1&ev=x"],
    ["Google Analytics", "https://region1.google-analytics.com/g/collect?v=2", "fetch", "POST"], ["Google Analytics", "https://sgtm.example.com/g/collect?v=2&tid=G-1", "fetch"],
    ["Google Analytics", "https://www.example.com/g/collect", "fetch"], ["Google Analytics", "https://www.example.com/collect?v=1", "fetch"], ["Google Analytics", "https://www.example.com/collect?tid=UA-1", "script"],
    ["Matomo", "https://www.example.com/stats/matomo.php?idsite=1", "fetch"], ["Matomo", "https://example.com/piwik.php", "script"], ["Adobe Analytics", "https://www.example.com/b/ss/shop/1/JS-2.0/s1", "script"],
    ["the site itself", "https://www.example.com/a.png?w=3"], ["the site itself", "https://cdn.example.com/api?x=1", "fetch"], ["the site itself", "https://cdn.example.com/frame?x=1", "document"],
    ["not recognised", "https://cdn.example.net/a.png"], ["not recognised", "https://cdn.example.net/frame?x=1", "document"], ["not recognised", "https://cdn.example.net/x?e=1", "other"],
    ["Google Ads", "https://googleads.g.doubleclick.net/pagead/viewthroughconversion/1/?fmt=3", "script"], ["Google Ads", "https://www.google.co.uk/pagead/1p-user-list/1/"], ["Google Ads", "https://www.googleadservices.com/pagead/conversion/1/?fmt=4", "script"],
    ["Google Tag Manager", "https://www.googletagmanager.com/a?id=GTM-TEST001"], ["Google Tag Manager", "https://www.googletagmanager.com/gtag/js?id=GTM-TEST001", "script"],
    ["the site itself", "https://www.example.com/api/order", "fetch", "POST"], ["the site itself", "https://www.example.com/x", "fetch", "PUT"], ["the site itself", "https://www.example.com/stream", "eventsource"],
    ["not recognised", "https://hits.example.net/x", "fetch", "POST"], ["not recognised", "https://hits.example.net/i.gif?e=buy"], ["not recognised", "https://hits.example.net/i", "script", "HEAD"], ["not recognised", "https://notexample.com/x", "document", "POST"],
  ]) assert.equal(verdict(url, type, method), vendor, url);
  assert.equal(verdict("https://other.example.net/?a=1", "document", "GET", { mainPage: true }), "load");
  assert.equal(verdict("https://other.example.net/a.png?a=1", "image", "GET", { mainPage: true }), "load");
  assert.equal(verdict("https://shop.example.net/order", "document", "POST", { mainPage: true }), "not recognised");
  assert.ok(!ownSite("api.example.com", "shop.example.com") && !ownSite("evilexample.com", "example.com"));
  assert.equal(previewAddress("http://www.googletagmanager.com/gtm.js?id=GTM-X&l=dl&gtm_auth=old", { environmentId: "4", code: "c" }), "https://www.googletagmanager.com/gtm.js?id=GTM-X&l=dl&gtm_auth=c&gtm_preview=env-4&gtm_cookies_win=x");
});

test("private addresses are refused by number and by name, unless they are what was typed", async () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.31.0.1", "192.168.1.1", "169.254.169.254", "0.0.0.0", "::1", "::", "fd00::1", "fe80::1", "::ffff:10.0.0.1"]) assert.ok(isPrivate(ip), ip);
  for (const ip of ["8.8.8.8", "172.32.0.1", "2606:4700::1111"]) assert.ok(!isPrivate(ip), ip);
  for (const url of ["http://127.0.0.1:1/", "http://2130706433:1/", "http://[::1]:1/", "http://[::ffff:127.0.0.1]:1/", "http://localhost:1/"]) {
    await assert.rejects(fetchWeb(url, { typed: "localhost:2" }), { code: "PRIVATE_ADDRESS" }, url);
    await assert.rejects(fetchWeb(url, { typed: new URL(url).host }), (err) => err.code !== "PRIVATE_ADDRESS");
  }
});
