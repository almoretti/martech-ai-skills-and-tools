// Runs the skill's script against fixture CLIs placed alone on the PATH: no credentials or network needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { scriptFromShim } from "../skills/paid-organic-overlap/scripts/overlap.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = join(root, "skills/paid-organic-overlap/scripts/overlap.mjs");
const HELP = {
  "google-ads-axi": "usage: google-ads-axi <command> <customer-id> [<id>…]\nreport flags: --json\n",
  "gsc-axi": "usage: gsc-axi <command> <site> [args]\njson: --json on the performance commands\n",
};
const ad = (search_term, cost, conversions, clicks, impressions = 100) => ({ search_term, impressions, clicks, cost, conversions });
const seo = (query, clicks, impressions, position) => ({ query, clicks, impressions, ctr: "1%", position });
const adsDoc = (rows, extra) => ({ customer: "1234567890", count: rows.length, more: false, total: rows.length, rows, ...extra });
const gscDoc = (rows, extra) => ({ site: "sc-domain:example.com", count: rows.length, more: false, rows, ...extra });

// clis: name -> { help, doc, code }. Each fixture logs its arguments, as npm would install it on this system.
function run(clis, args = []) {
  const dir = mkdtempSync(join(tmpdir(), "overlap-"));
  const log = join(dir, "calls.jsonl");
  for (const [name, { help = HELP[name], doc = {}, code = 0 }] of Object.entries(clis)) {
    const js = `const args = process.argv.slice(2);
require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify([${JSON.stringify(name)}, ...args]) + "\\n");
if (args.includes("--help")) process.stdout.write(${JSON.stringify(help)});
else { process.stdout.write(${JSON.stringify(JSON.stringify(doc))}); process.exitCode = ${code}; }
`;
    if (process.platform === "win32") {
      mkdirSync(join(dir, "node_modules", name), { recursive: true });
      writeFileSync(join(dir, "node_modules", name, "cli.js"), js);
      writeFileSync(join(dir, `${name}.cmd`), shim(name));
    } else writeFileSync(join(dir, name), `#!${process.execPath}\n${js}`, { mode: 0o755 });
  }
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^path$/i.test(k))), PATH: dir };
  const r = spawnSync(process.execPath, [SCRIPT, "--customer", "1234567890", "--site", "example.com", ...args], { encoding: "utf8", env });
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  return { ...r, calls: calls.filter((c) => !c.includes("--help")), doc: r.status === 0 ? JSON.parse(r.stdout) : undefined };
}
const shim = (name) => `@ECHO off\r\nSETLOCAL\r\n"%_prog%"  "%dp0%\\node_modules\\${name}\\cli.js" %*\r\n`;
const both = (ads, gsc) => ({ "google-ads-axi": { doc: ads }, "gsc-axi": { doc: gsc } });
const flag = (call, name) => call[call.indexOf(name) + 1];

test("joins on the normalised query into four groups and sums duplicates", () => {
  const { doc, stderr } = run(
    both(
      adsDoc([ad("red shoes", 10.1, 1, 5), ad("Red  Shoes", 5.2, 0.5, 3), ad("blue shoes", 8, 0, 4), ad("green shoes", 20, 2, 9)]),
      // red shoes: (1 * 300 + 5 * 100) / 400 = 2; a plain average would be 3
      gscDoc([seo("red shoes", 30, 300, 1), seo("red shoes ", 2, 100, 5), seo("blue shoes", 1, 50, 8.4), seo("acme boots", 7, 90, 1.2)]),
    ),
    ["--brand", "^ACME"],
  );
  assert.equal(stderr, "");
  assert.deepEqual(doc.groups.paid_with_organic_top_3.rows, [
    { query: "red shoes", brand: false, cost: 15.3, conversions: 1.5, paid_clicks: 8, organic_clicks: 32, organic_impressions: 400, organic_position: 2 },
  ]);
  assert.deepEqual(doc.groups.paid_with_weaker_organic.rows.map((r) => [r.query, r.organic_position]), [["blue shoes", 8.4]]);
  const unseen = doc.groups.paid_not_seen_in_search_console;
  assert.deepEqual([unseen.cost, unseen.rows[0].query, unseen.rows[0].organic_position], [20, "green shoes", null]);
  const organic = doc.groups.organic_not_seen_in_paid.rows[0];
  assert.deepEqual([organic.query, organic.brand, organic.cost, organic.organic_clicks], ["acme boots", true, null, 7]);
  assert.deepEqual(doc.warnings, []);
  assert.match(doc.limits.join(" "), /Performance Max.*anonymised.*incrementality/s);
});

test("both sides get the same explicit dates and limit; the default range ends 3 days ago", () => {
  const { calls, doc } = run(both(adsDoc([ad("a", 1, 0, 1)]), gscDoc([seo("a", 1, 1, 1)])));
  assert.deepEqual(calls.map((c) => c.slice(0, 3)), [["google-ads-axi", "search-terms", "1234567890"], ["gsc-axi", "top-queries", "example.com"]]);
  for (const name of ["--start", "--end", "--limit"]) assert.equal(flag(calls[0], name), flag(calls[1], name));
  assert.equal(flag(calls[0], "--end"), doc.end);
  assert.equal(Math.round((Date.now() - Date.parse(doc.end)) / 864e5 - 0.5), 3);
  assert.equal((Date.parse(doc.end) - Date.parse(doc.start)) / 864e5, 27);
});

test("explicit recent dates reach both CLIs and warn that Search Console trails", () => {
  const day = (ago) => new Date(Date.now() - ago * 864e5).toISOString().slice(0, 10);
  const [start, end] = [day(6), day(0)];
  const { calls, doc } = run(both(adsDoc([ad("a", 1, 0, 1)]), gscDoc([seo("a", 1, 1, 1)])), ["--start", start, "--end", end]);
  assert.deepEqual(calls.map((c) => [c[0], flag(c, "--start"), flag(c, "--end")]), [["google-ads-axi", start, end], ["gsc-axi", start, end]]);
  assert.equal(doc.warnings.length, 1);
  assert.match(doc.warnings[0], /final data up to about .* fewer days than Google Ads/);
});

test("position 3 is top 3 and position 3.1 is weaker", () => {
  const { doc } = run(both(adsDoc([ad("at", 1, 0, 1), ad("past", 1, 0, 1)]), gscDoc([seo("at", 1, 100, 3), seo("past", 1, 100, 3.1)])));
  assert.deepEqual(doc.groups.paid_with_organic_top_3.rows.map((r) => r.query), ["at"]);
  assert.deepEqual(doc.groups.paid_with_weaker_organic.rows.map((r) => r.query), ["past"]);
});

test("the group follows the unrounded position: 3.04 is weaker, though it prints as 3; float error does not count", () => {
  const { groups } = run(both(
    adsDoc([ad("past", 1, 0, 1), ad("exact", 1, 0, 1)]),
    // past: (3 * 60 + 3.1 * 40) / 100 = 3.04; exact: 3, but floating point makes it 3.0000000000000004
    gscDoc([seo("past", 1, 60, 3), seo("Past", 1, 40, 3.1), seo("exact", 1, 1, 2.4), seo("Exact", 1, 3, 3.2)]),
  )).doc;
  assert.deepEqual(groups.paid_with_weaker_organic.rows.map((r) => [r.query, r.organic_position]), [["past", 3]]);
  assert.deepEqual(groups.paid_with_organic_top_3.rows.map((r) => [r.query, r.organic_position]), [["exact", 3]]);
});

test("sums add unrounded values: 100 queries of 0.004 conversions and cost make 0.4", () => {
  const ads = Array.from({ length: 100 }, (_, i) => ad(`${i % 2 ? "acme" : "red"} ${i}`, 0.004, 0.004, 1));
  const group = run(both(adsDoc(ads), gscDoc([])), ["--brand", "acme"]).doc.groups.paid_not_seen_in_search_console;
  assert.deepEqual([group.cost, group.conversions], [0.4, 0.4]);
  for (const part of [group.brand, group.non_brand]) assert.deepEqual([part.cost, part.conversions], [0.2, 0.2]);
  assert.deepEqual([group.rows[0].cost, group.rows[0].conversions], [0, 0]);
});

test("--brand adds brand and non-brand sums over the whole group, past --top; without it there are none", () => {
  const data = both(
    adsDoc([ad("acme shoes", 10, 1, 5), ad("acme boots", 4, 0.5, 2), ad("red shoes", 7, 2, 3)]),
    gscDoc([seo("acme shoes", 30, 100, 1), seo("acme boots", 20, 100, 1), seo("red shoes", 6, 100, 2), seo("acme hats", 9, 100, 1)]),
  );
  const { groups } = run(data, ["--brand", "acme", "--top", "1"]).doc;
  const top = groups.paid_with_organic_top_3;
  assert.equal(top.rows.length, 1);
  assert.deepEqual(top.brand, { queries: 2, cost: 14, conversions: 1.5, paid_clicks: 7, organic_clicks: 50 });
  assert.deepEqual(top.non_brand, { queries: 1, cost: 7, conversions: 2, paid_clicks: 3, organic_clicks: 6 });
  assert.deepEqual(groups.organic_not_seen_in_paid.brand, { queries: 1, organic_clicks: 9 });
  assert.deepEqual(groups.organic_not_seen_in_paid.non_brand, { queries: 0, organic_clicks: 0 });
  const plain = run(data).doc.groups.paid_with_organic_top_3;
  assert.ok(!("brand" in plain) && !("non_brand" in plain));
});

test("warns for each side that returned no rows", () => {
  const { doc } = run(both(adsDoc([]), gscDoc([])));
  assert.equal(doc.warnings.length, 2);
  assert.match(doc.warnings[0], /Google Ads returned 0 search terms/);
  assert.match(doc.warnings[1], /Search Console returned 0 queries/);
});

test("stops when a row lacks a column or a number is not finite", () => {
  const goodAd = ad("a", 1, 0, 1);
  const goodSeo = seo("a", 1, 1, 1);
  const cases = [
    [[goodAd, { ...goodAd, cost: undefined }], [goodSeo], /google-ads-axi: column cost is missing in row 2/],
    [[{ ...goodAd, search_term: undefined }], [goodSeo], /google-ads-axi: column search_term is missing in row 1/],
    [[{ ...goodAd, conversions: "1.5" }], [goodSeo], /google-ads-axi: column conversions is not a finite number in row 1/],
    [[goodAd], [{ ...goodSeo, position: null }], /gsc-axi: column position is not a finite number in row 1/],
    [[goodAd], [{ ...goodSeo, query: null }], /gsc-axi: column query is not text in row 1/],
  ];
  for (const [ads, gsc, message] of cases) {
    const r = run(both(adsDoc(ads), gscDoc(gsc)));
    assert.equal(r.status, 1);
    assert.match(r.stderr, message);
    assert.equal(r.stdout, "");
  }
});

test("--country filters Search Console only and says the sides differ; user text arrives as one argument", () => {
  const { calls, doc } = run(both(adsDoc([]), gscDoc([])), ["--country", "GBR", "--site", 'x" & echo $(id) %PATH%']);
  assert.equal(flag(calls[1], "--filter"), "country equals gbr");
  assert.ok(!calls[0].includes("--filter"));
  assert.equal(calls[1][2], 'x" & echo $(id) %PATH%');
  assert.match(doc.limits[0], /Not like for like.*gbr/);
});

test("warns for each side that was cut off, and sums cover rows that --top hides", () => {
  const ads = adsDoc([ad("a", 2, 0, 1), ad("b", 3, 0, 1)], { more: true, total: 900 });
  const { doc } = run(both(ads, gscDoc([seo("z", 1, 1, 1)], { more: true })), ["--top", "1"]);
  assert.equal(doc.warnings.length, 2);
  assert.match(doc.warnings[0], /Google Ads was cut off at 2 rows of 900/);
  assert.match(doc.warnings[1], /Search Console was cut off at 1 rows/);
  const g = doc.groups.paid_not_seen_in_search_console;
  assert.deepEqual([g.queries, g.cost, g.rows_shown, g.rows.map((r) => r.query)], [2, 5, 1, ["b"]]);
});

test("stops before any data call when a CLI is missing, is another project's or has no --json", () => {
  const ok = both(adsDoc([]), gscDoc([]));
  const cases = [
    [{ "google-ads-axi": ok["google-ads-axi"] }, /gsc-axi is not installed[\s\S]*CLI\/gsc-axi && npm install && npm link/],
    [{ "gsc-axi": ok["gsc-axi"] }, /google-ads-axi is not installed[\s\S]*CLI\/google-ads-axi && npm install/],
    [{ ...ok, "gsc-axi": { help: "usage: gsc-axi [command] [args] [flags]\n  sc-domain:example.com --json\n" } }, /not the one this skill needs[\s\S]*npm uninstall -g gsc-axi[\s\S]*CLI\/gsc-axi/],
    [{ ...ok, "gsc-axi": { help: "usage: gsc-axi <command> <site>\n" } }, /too old: it has no --json/],
  ];
  for (const [clis, message] of cases) {
    const r = run(clis);
    assert.equal(r.status, 1);
    assert.match(r.stderr, message);
    assert.equal(r.stdout, "");
    assert.deepEqual(r.calls, []);
  }
});

test("a CLI's own error and help reach the user; bad flags exit 2 without a data call", () => {
  const r = run({ ...both(adsDoc([]), {}), "gsc-axi": { doc: { error: "no usable Google credentials", code: "AUTH_ERROR", help: ["Run `gsc-axi auth login`"] }, code: 1 } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /gsc-axi: no usable Google credentials\n {2}Run `gsc-axi auth login`/);
  for (const bad of [["--start", "2026-02-31"], ["--country", "gb"], ["--limit", "0"], ["--brand", "("], ["--nope"]]) {
    const b = run(both(adsDoc([]), gscDoc([])), bad);
    assert.equal(b.status, 2, bad.join(" "));
    assert.deepEqual(b.calls, []);
  }
});

test("on Windows the script's path is read from npm's .cmd shim, and any other shim is refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "shim-"));
  assert.equal(scriptFromShim(dir, "gsc-axi"), undefined);
  writeFileSync(join(dir, "gsc-axi.cmd"), shim("gsc-axi"));
  assert.equal(scriptFromShim(dir, "gsc-axi"), join(dir, "node_modules", "gsc-axi", "cli.js"));
  writeFileSync(join(dir, "gsc-axi.cmd"), "@volta run %~n0 %*\r\n");
  assert.throws(() => scriptFromShim(dir, "gsc-axi"), /not a shim made by npm/);
});

test("the --help text the skill looks for is still in the CLIs", () => {
  for (const [name, form] of [["google-ads-axi", "<command> <customer-id>"], ["gsc-axi", "<command> <site>"]]) {
    const src = readFileSync(join(root, "CLI", name, "src/cli.js"), "utf8");
    assert.ok(src.includes(`const BIN = "${name}"`) && src.includes(`TOP_HELP = \`usage: \${BIN} ${form}`), name);
  }
});
