// Runs the CLI in-process against a mocked Search Console API and token: no credentials or network needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { main } from "../src/cli.js";

const SITES = { siteEntry: [{ siteUrl: "sc-domain:example.com", permissionLevel: "siteOwner" }] };

// route(url, body) -> response body; lets one test answer the sites list, row queries and totals differently
async function run(argv, { route = () => ({}), status = 200, env = {} } = {}) {
  let out = "";
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url: String(url), method: init.method, body });
    const s = typeof status === "function" ? status(String(url), body) : status;
    return { ok: s < 400, status: s, headers: new Map(), text: async () => JSON.stringify(s < 400 ? route(String(url), body) : { error: { message: "nope" } }) };
  };
  process.exitCode = 0;
  await main({ argv, env, fetchImpl, getToken: async () => "tok", sleep: async () => {}, stdout: { write: (s) => (out += s) } });
  const code = process.exitCode;
  process.exitCode = 0;
  return { out, code, calls };
}
const isTotals = (b) => b && Array.isArray(b.dimensions) && b.dimensions.length === 0;
const row = (keys, clicks, impressions, position, ctr = clicks / impressions) => ({ keys, clicks, impressions, ctr, position });

test("bare domain resolves to the property; top-queries sends the default range and shapes rows with totals", async () => {
  const r = await run(["top-queries", "example.com"], {
    route: (url, b) => (url.endsWith("/sites") ? SITES : isTotals(b) ? { rows: [row([], 30, 1000, 7.25)] } : { rows: [row(["shoes"], 20, 400, 3.14), row(["boots"], 10, 600, 9.9)] }),
  });
  assert.equal(r.code, 0);
  const q = r.calls.find((c) => c.body && c.body.dimensions?.length);
  assert.match(q.url, /sites\/sc-domain%3Aexample\.com\/searchAnalytics\/query$/);
  assert.deepEqual(q.body.dimensions, ["query"]);
  const days = (Date.parse(q.body.endDate) - Date.parse(q.body.startDate)) / 864e5 + 1;
  assert.equal(days, 28);
  assert.match(r.out, /site: "sc-domain:example.com"/);
  assert.match(r.out, /totals:\n  clicks: 30/);
  assert.match(r.out, /shoes,20,400,5%,3.1/);
});

test("filters become dimensionFilterGroups; bad filters are usage errors before any request", async () => {
  const ok = await run(["top-pages", "sc-domain:example.com", "--filter", "query contains shoe", "--filter", "country equals gbr"], { route: () => ({ rows: [] }) });
  assert.deepEqual(ok.calls[0].body.dimensionFilterGroups[0].filters, [
    { dimension: "query", operator: "contains", expression: "shoe" },
    { dimension: "country", operator: "equals", expression: "gbr" },
  ]);
  assert.match(ok.out, /0 rows for sc-domain:example.com in this range with these filters/);
  const bad = await run(["top-pages", "sc-domain:example.com", "--filter", "colour is red"]);
  assert.equal(bad.code, 2);
  assert.equal(bad.calls.length, 0);
});

test("unknown flag and bad dates exit 2 without a request", async () => {
  const a = await run(["top-queries", "sc-domain:example.com", "--bogus", "1"]);
  assert.equal(a.code, 2);
  assert.match(a.out, /unknown flag --bogus/);
  const b = await run(["top-queries", "sc-domain:example.com", "--start", "2026/01/01"]);
  assert.equal(b.code, 2);
  assert.equal(a.calls.length + b.calls.length, 0);
});

test("page-queries filters on the page and groups by query", async () => {
  const r = await run(["page-queries", "sc-domain:example.com", "https://example.com/p"], { route: () => ({ rows: [row(["q"], 1, 10, 4)] }) });
  const q = r.calls.find((c) => c.body?.dimensions?.length);
  assert.deepEqual(q.body.dimensions, ["query"]);
  assert.deepEqual(q.body.dimensionFilterGroups[0].filters, [{ dimension: "page", operator: "equals", expression: "https://example.com/p" }]);
});

test("rows past the API's 25,000 cap are paged with startRow", async () => {
  let n = 0;
  const r = await run(["query", "sc-domain:example.com", "--dimensions", "query,page", "--limit", "30000"], {
    route: (url, b) => (isTotals(b) ? { rows: [] } : { rows: Array.from({ length: b.rowLimit === 25000 ? 25000 : 3 }, () => row([`q${n++}`, "/"], 1, 1, 1)) }),
  });
  const pages = r.calls.filter((c) => c.body?.dimensions?.length);
  assert.equal(pages.length, 2);
  assert.equal(pages[1].body.startRow, 25000);
  assert.equal(pages[1].body.rowLimit, 5000);
});

test("compare joins two equal periods and ranks by click change", async () => {
  const r = await run(["compare", "sc-domain:example.com", "--start", "2026-03-01", "--end", "2026-03-07"], {
    route: (url, b) => {
      if (isTotals(b)) return { rows: [row([], b.startDate === "2026-03-01" ? 50 : 40, 1000, 5)] };
      return b.startDate === "2026-03-01" ? { rows: [row(["up"], 30, 300, 3), row(["new"], 5, 50, 8)] } : { rows: [row(["up"], 10, 200, 6), row(["gone"], 12, 100, 4)] };
    },
  });
  const prev = r.calls.find((c) => c.body?.startDate === "2026-02-22");
  assert.equal(prev.body.endDate, "2026-02-28");
  assert.match(r.out, /clicks: 50 \(\+10\)/);
  assert.match(r.out, /up,30,20,100,3,3/); // +20 clicks, position 6 -> 3 is +3
  assert.match(r.out, /gone,0,-12/);
});

test("opportunities keeps positions 5-20 with enough impressions, most impressions first", async () => {
  const r = await run(["opportunities", "sc-domain:example.com"], {
    route: () => ({ rows: [row(["a", "/a"], 5, 500, 7), row(["b", "/b"], 9, 900, 2), row(["c", "/c"], 1, 50, 9), row(["d", "/d"], 3, 1500, 15)] }),
  });
  assert.match(r.out, /count: 2/);
  assert.ok(r.out.indexOf("d,/d") < r.out.indexOf("a,/a"));
  assert.doesNotMatch(r.out, /b,\/b|c,\/c/);
});

test("low-ctr compares each query with the site's own median CTR at that position", async () => {
  const r = await run(["low-ctr", "sc-domain:example.com"], {
    route: () => ({ rows: [row(["x"], 50, 1000, 3), row(["y"], 48, 1000, 3), row(["z"], 5, 1000, 3), row(["w"], 52, 1000, 3)] }),
  });
  assert.match(r.out, /count: 1/);
  assert.match(r.out, /z,5,1000/);
});

test("cannibalization lists queries split across pages", async () => {
  const r = await run(["cannibalization", "sc-domain:example.com"], {
    route: () => ({ rows: [row(["shoes", "/a"], 5, 300, 4), row(["shoes", "/b"], 3, 200, 6), row(["boots", "/c"], 9, 900, 2)] }),
  });
  assert.match(r.out, /count: 1/);
  assert.match(r.out, /shoes,500,2,"\/a \(pos 4, 60%\) \| \/b \(pos 6, 40%\)"/);
});

test("inspect summarises each URL's index status", async () => {
  const r = await run(["inspect", "sc-domain:example.com", "https://example.com/a"], {
    route: () => ({ inspectionResult: { indexStatusResult: { verdict: "FAIL", coverageState: "Crawled - currently not indexed", googleCanonical: "https://example.com/a" } } }),
  });
  assert.equal(r.calls[0].body.inspectionUrl, "https://example.com/a");
  assert.equal(r.calls[0].body.siteUrl, "sc-domain:example.com");
  assert.match(r.out, /Crawled - currently not indexed/);
  assert.match(r.out, /not passing/);
});

test("writes need --yes; --dry-run previews; --yes asks for the write scope", async () => {
  const args = ["submit-sitemap", "sc-domain:example.com", "https://example.com/sitemap.xml"];
  const no = await run(args);
  assert.equal(no.code, 2);
  assert.equal(no.calls.length, 0);
  const dry = await run([...args, "--dry-run"]);
  assert.match(dry.out, /PUT/);
  assert.equal(dry.calls.length, 0);
  let wrote = false;
  let out = "";
  process.exitCode = 0;
  await main({
    argv: [...args, "--yes"],
    env: {},
    fetchImpl: async (url, init) => ({ ok: true, status: 204, headers: new Map(), text: async () => "" }),
    getToken: async (env, write) => ((wrote = write), "tok"),
    sleep: async () => {},
    stdout: { write: (s) => (out += s) },
  });
  assert.equal(wrote, true);
  assert.match(out, /done: submit-sitemap/);
});

test("API errors keep Google's message and suggest the fix", async () => {
  const r = await run(["top-queries", "sc-domain:example.com"], { status: 403 });
  assert.equal(r.code, 1);
  assert.match(r.out, /Search Console API 403: nope/);
  assert.match(r.out, /gsec-axi sites/);
});

test("home lists the properties", async () => {
  const r = await run([], { route: () => SITES });
  assert.match(r.out, /sites\[1\]\{site,permission\}/);
  assert.match(r.out, /"sc-domain:example.com",siteOwner/);
});

test("auth login --manual prints a sign-in link for another device; --code without a code is a usage error", async () => {
  const env = { GSC_CLIENT_ID: "id.apps.googleusercontent.com", GSC_CLIENT_SECRET: "s", GSC_CONFIG_DIR: "/nonexistent" };
  const m = await run(["auth", "login", "--manual"], { env });
  assert.match(m.out, /redirect_uri=http%3A%2F%2F127\.0\.0\.1%3A8765/);
  assert.match(m.out, /webmasters\.readonly/);
  const c = await run(["auth", "login", "--code", "http://127.0.0.1:8765/?error=access_denied"], { env });
  assert.equal(c.code, 2);
});

test("--json prints the TOON view's data with rows, count and more", async () => {
  const route = (url, b) => (isTotals(b) ? { rows: [row([], 30, 1000, 7.25)] } : { rows: [row(["shoes"], 20, 400, 3.14), row(["boots"], 10, 600, 9.9)].slice(0, b.rowLimit) });
  const doc = async (...flags) => JSON.parse((await run(["top-queries", "sc-domain:example.com", "--json", ...flags], { route })).out);
  const all = await doc("--limit", "2"); // exactly as many rows as the limit: nothing more
  assert.deepEqual(all.rows[0], { query: "shoes", clicks: 20, impressions: 400, ctr: "5%", position: 3.1 });
  assert.deepEqual([all.count, all.more, all.site, all.totals.clicks], [2, false, "sc-domain:example.com", 30]);
  assert.doesNotMatch(all.help.join(), /more rows/);
  const cut = await doc("--limit", "1");
  assert.deepEqual([cut.rows.length, cut.count, cut.more], [1, 1, true]);
  assert.match(cut.help[0], /more rows/);
  const none = JSON.parse((await run(["dates", "sc-domain:example.com", "--json"], { route: () => ({}) })).out);
  assert.deepEqual([none.rows, none.count, none.more], [[], 0, false]);
  assert.match(none.message, /^0 rows/);
  const toon = await run(["top-queries", "sc-domain:example.com", "--limit", "2"], { route }); // without --json: as before
  assert.match(toon.out, /2 \(limit; more may exist\)/);
  assert.match(toon.out, /--limit 8/);
  assert.equal(toon.calls[0].body.rowLimit, 2);
});

test("--json errors are JSON with the usual exit codes", async () => {
  const site = "sc-domain:example.com";
  for (const argv of [["top-queries", site, "--json", "--bogus"], ["top-queries", site, "--limit", "0", "--json"], ["nope", "--json"], ["--json", "top-queries", site], ["sites", "--json"]]) {
    const r = await run(argv);
    assert.equal(r.code, 2, argv.join(" "));
    assert.equal(JSON.parse(r.out).code, "VALIDATION_ERROR");
    assert.equal(r.calls.length, 0);
  }
  const api = await run(["top-queries", site, "--json"], { status: 403 });
  assert.equal(api.code, 1);
  const e = JSON.parse(api.out);
  assert.equal(e.code, "HTTP_403");
  assert.match(e.error, /nope/);
  assert.match(e.help[0], /gsec-axi sites/);
});

test("update prints the repository steps and never asks npm", async (t) => {
  const fetched = t.mock.method(globalThis, "fetch", async () => { throw new Error("no network"); });
  for (const flags of [[], ["--check"], ["--help"]]) {
    const r = await run(["update", ...flags]);
    assert.equal(r.code, 0);
    assert.match(r.out, /`git pull`[\s\S]*CLI\/gsec-axi: `npm install`/);
    assert.equal(r.calls.length, 0);
  }
  assert.match(JSON.parse((await run(["update", "--json"])).out).steps[0], /git pull/);
  assert.equal(fetched.mock.callCount(), 0);
  assert.doesNotMatch((await run(["--help"])).out, /built-in|latest published/);
});
