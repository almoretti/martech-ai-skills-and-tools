// Runs the CLI in-process against a mocked API: no key, plan or network needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";

async function run(argv, { reply = { status: 200, body: {} }, key = "k" } = {}) {
  let out = "";
  const calls = [];
  const env = { AHREFS_API_KEY: key, XDG_CACHE_HOME: mkdtempSync(join(tmpdir(), "ahrefs-axi-")) };
  const fetchImpl = async (url, init) => {
    calls.push({ url: new URL(url), init });
    return { ok: reply.status < 400, status: reply.status, text: async () => JSON.stringify(reply.body) };
  };
  process.exitCode = 0;
  await main({ argv, env, fetchImpl, stdout: { write: (s) => (out += s) } });
  const code = process.exitCode;
  process.exitCode = 0;
  return { out, code, calls };
}

test("alias with a positional target, defaults applied, rows counted, more-rows hint and unit estimate", async () => {
  const rows = Array.from({ length: 20 }, (_, i) => ({ domain: `d${i}.com`, domain_rating: 50 }));
  const r = await run(["referring-domains", "ahrefs.com"], { reply: { status: 200, body: { refdomains: rows } } });
  assert.equal(r.code, 0);
  const u = r.calls[0].url;
  assert.equal(u.pathname, "/v3/site-explorer/refdomains");
  assert.equal(u.searchParams.get("target"), "ahrefs.com");
  assert.equal(u.searchParams.get("limit"), "20");
  assert.equal(u.searchParams.get("select"), "domain,domain_rating,links_to_target,first_seen");
  assert.match(r.out, /count: 20 rows \(limit 20; more may exist\)/);
  assert.match(r.out, /refdomains\[20\]\{domain,domain_rating\}/);
  assert.match(r.out, /--limit 100/);
  assert.match(r.out, /units: ~80 /); // 4 fields x 20 rows
});

test("empty list says 0 rows with the subject", async () => {
  const r = await run(["site-explorer", "anchors", "example.com"], { reply: { status: 200, body: { anchors: [] } } });
  assert.match(r.out, /anchors: 0 rows for example.com/);
});

test("required date defaults to today; object result passes through", async () => {
  const r = await run(["domain-rating", "ahrefs.com"], { reply: { status: 200, body: { domain_rating: { domain_rating: 91, ahrefs_rank: 3 } } } });
  assert.equal(r.calls[0].url.searchParams.get("date"), new Date().toISOString().slice(0, 10));
  assert.match(r.out, /domain_rating: 91/);
});

test("unknown flag is a usage error (exit 2) that lists the valid flags", async () => {
  const r = await run(["referring-domains", "ahrefs.com", "--bogus", "1"]);
  assert.equal(r.code, 2);
  assert.match(r.out, /unknown flag --bogus/);
  assert.match(r.out, /--order-by/);
  assert.equal(r.calls.length, 0);
});

test("enum values are checked before any request", async () => {
  const r = await run(["referring-domains", "ahrefs.com", "--mode", "everything"]);
  assert.equal(r.code, 2);
  assert.match(r.out, /one of: exact, prefix, domain, subdomains/);
});

test("missing select without a default names fields to pick", async () => {
  const r = await run(["site-explorer", "broken-backlinks", "ahrefs.com"]);
  assert.equal(r.code, 2);
  assert.match(r.out, /--fields is required/);
});

test("missing key is a config error with the fix", async () => {
  const r = await run(["referring-domains", "ahrefs.com"], { key: "" });
  assert.equal(r.code, 1);
  assert.match(r.out, /AHREFS_API_KEY is not set/);
});

test("403 names the plan the report needs", async () => {
  const r = await run(["referring-domains", "ahrefs.com"], { reply: { status: 403, body: { error: "Insufficient plan" } } });
  assert.equal(r.code, 1);
  assert.match(r.out, /Ahrefs API 403: Insufficient plan/);
  assert.match(r.out, /lite\+/);
});

test("POST endpoints send a typed JSON body", async () => {
  const r = await run(["site-explorer", "traffic-metrics", "ahrefs.com", "--fields", "visits,visitors"], { reply: { status: 200, body: { metrics: { visits: 1 } } } });
  const c = r.calls[0];
  assert.equal(c.init.method, "POST");
  assert.deepEqual(JSON.parse(c.init.body), { select: ["visits", "visitors"], target: "ahrefs.com" });
});

test("a one-endpoint tool takes the positional directly", async () => {
  const r = await run(["serp-overview", "best crm"], { reply: { status: 200, body: { positions: [{ position: 1 }] } } });
  assert.equal(r.calls[0].url.pathname, "/v3/serp-overview/serp-overview");
  assert.equal(r.calls[0].url.searchParams.get("keyword"), "best crm");
});

test("long text is truncated with its size, --full shows it", async () => {
  const body = { anchors: [{ anchor: "x".repeat(900) }] };
  const short = await run(["anchors", "a.com"], { reply: { status: 200, body } });
  assert.match(short.out, /truncated, 900 chars total/);
  assert.match(short.out, /--full/);
  const full = await run(["anchors", "a.com", "--full"], { reply: { status: 200, body } });
  assert.doesNotMatch(full.out, /truncated/);
});

test("endpoint help lists flags, fields, plan and cost without calling the API", async () => {
  const r = await run(["site-explorer", "refdomains", "--help"]);
  assert.equal(r.calls.length, 0);
  assert.match(r.out, /plan: lite\+/);
  assert.match(r.out, /fields: "anchor,/);
});

test("update prints the repository steps and never asks npm", async (t) => {
  const fetched = t.mock.method(globalThis, "fetch", async () => { throw new Error("no network"); });
  for (const flags of [[], ["--check"], ["--help"]]) {
    const r = await run(["update", ...flags]);
    assert.equal(r.code, 0);
    assert.match(r.out, /`git pull`[\s\S]*CLI\/ahrefs-axi: `npm install`/);
    assert.equal(r.calls.length, 0);
  }
  assert.equal(fetched.mock.callCount(), 0);
  assert.doesNotMatch((await run(["--help"])).out, /built-in|latest published/);
});
