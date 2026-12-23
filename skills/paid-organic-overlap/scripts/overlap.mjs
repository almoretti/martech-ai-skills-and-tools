#!/usr/bin/env node
// Joins Google Ads search terms with Search Console queries over the same dates and prints one JSON document.
// No dependencies; reads through the google-ads-axi and gsc-axi CLIs, which hold the credentials.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const REPO = "https://github.com/almoretti/martech-ai-skills-and-tools";
const LAG_DAYS = 3; // Search Console's final data trails by about three days
const TOP_POSITION = 3;
// `mark` is a line of the CLI's own --help: the npm package named gsc-axi is another project with the same command name.
// `text` and `numbers` are the columns read from its rows.
const CLIS = {
  "google-ads-axi": {
    mark: "usage: google-ads-axi <command> <customer-id>",
    text: "search_term",
    numbers: ["cost", "conversions", "clicks", "impressions"],
  },
  "gsc-axi": {
    mark: "usage: gsc-axi <command> <site>",
    wrong: "The npm package named gsc-axi is an unrelated project: remove it with `npm uninstall -g gsc-axi`, then install ours:",
    text: "query",
    numbers: ["clicks", "impressions", "position"],
  },
};

const HELP = `usage: node overlap.mjs --customer <google-ads-customer-id> --site <search-console-property> [flags]
  --start, --end   YYYY-MM-DD, sent to both sides (default: the 28 days ending ${LAG_DAYS} days ago)
  --days           length of the default range (default 28)
  --limit          rows to read from each side (default 10000)
  --country        ISO-3 code, e.g. gbr: limits Search Console only, to match the countries the ads target
  --brand          regular expression, any case: labels each query brand true or false, and adds brand and non-brand sums
  --top            rows to print per group (default 25); sums always cover the whole group
needs google-ads-axi and gsc-axi from ${REPO}, both signed in
`;

class Stop extends Error {
  constructor(message, help = [], exitCode = 1) {
    super(message);
    Object.assign(this, { help, exitCode });
  }
}
const usage = (message) => new Stop(message, ["Run with --help to see the flags"], 2);

// ---- running the CLIs ----------------------------------------------------------------------------------------------

const installSteps = (name) => [`git clone ${REPO}`, `cd martech-ai-skills-and-tools/CLI/${name} && npm install && npm link`, `Then sign in: see CLI/${name}/README.md`];

// npm's Windows .cmd shims only run through a shell, which would interpret user text. Read the script's path from the
// shim instead, and run it with node.
export function scriptFromShim(dir, name) {
  const shim = join(dir, `${name}.cmd`);
  if (!existsSync(shim)) return undefined;
  const script = readFileSync(shim, "utf8").match(/"%(?:~dp0|dp0%)\\?([^"%]+\.[cm]?js)"/i)?.[1];
  if (!script) throw new Stop(`${shim} is not a shim made by npm, so it cannot be run safely`, installSteps(name));
  return join(dir, ...script.split("\\"));
}

function commandFor(name) {
  if (process.platform !== "win32") return [name];
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const script = dir && scriptFromShim(dir.replaceAll('"', ""), name);
    if (script) return [process.execPath, script];
  }
  throw new Stop(`${name} is not installed`, installSteps(name));
}

function run(name, args, stderr = "inherit") {
  const [command, ...first] = commandFor(name);
  const r = spawnSync(command, [...first, ...args], { encoding: "utf8", maxBuffer: 2 ** 28, stdio: ["ignore", "pipe", stderr] });
  if (r.error?.code === "ENOENT") throw new Stop(`${name} is not installed`, installSteps(name));
  if (r.error) throw new Stop(`${name} could not run: ${r.error.message}`);
  return r;
}

function checkCli(name) {
  const { mark, wrong } = CLIS[name];
  const help = run(name, ["--help"], "ignore").stdout;
  if (!help.includes(mark)) throw new Stop(`the ${name} on the PATH is not the one this skill needs`, [...(wrong ? [wrong] : []), ...installSteps(name)]);
  if (!help.includes("--json")) throw new Stop(`${name} is too old: it has no --json`, ["Update it from the repository:", ...installSteps(name)]);
}

function read(name, args) {
  const { stdout, status } = run(name, [...args, "--json"]);
  let doc;
  try {
    doc = JSON.parse(stdout);
  } catch {
    throw new Stop(`${name} did not print JSON (exit code ${status})`, [`Run \`${name} ${args[0]} --help\` to check it`]);
  }
  if (doc.error) throw new Stop(`${name}: ${doc.error}`, doc.help);
  if (status !== 0 || !Array.isArray(doc.rows) || typeof doc.more !== "boolean") throw new Stop(`${name} printed an unexpected result (exit code ${status})`, ["Update it from the repository:", ...installSteps(name)]);
  checkRows(name, doc.rows);
  return doc;
}

// A missing or non-numeric value would otherwise turn a sum into NaN, or a query into the text "undefined".
function checkRows(name, rows) {
  const { text, numbers } = CLIS[name];
  rows.forEach((row, i) => {
    for (const column of [text, ...numbers]) {
      const value = row?.[column];
      const problem = value === undefined ? "is missing" : column === text ? typeof value !== "string" && "is not text" : !Number.isFinite(value) && "is not a finite number";
      if (problem) throw new Stop(`${name}: column ${column} ${problem} in row ${i + 1}`, ["Update it from the repository:", ...installSteps(name)]);
    }
  });
}

// ---- options -------------------------------------------------------------------------------------------------------

const shift = (date, days) => new Date(Date.parse(date) + days * 864e5).toISOString().slice(0, 10);

function options(argv) {
  let o;
  try {
    const string = { type: "string" };
    o = parseArgs({ args: argv, options: { customer: string, site: string, start: string, end: string, days: string, limit: string, country: string, brand: string, top: string, help: { type: "boolean" } } }).values;
  } catch (err) {
    throw usage(err.message);
  }
  if (o.help) return o;
  if (!o.customer || !o.site) throw usage("--customer and --site are required");
  for (const [name, fallback] of [["days", 28], ["limit", 10000], ["top", 25]]) {
    o[name] = Number(o[name] ?? fallback);
    if (!Number.isInteger(o[name]) || o[name] < 1) throw usage(`--${name} must be a positive whole number`);
  }
  for (const name of ["start", "end"]) {
    const v = o[name];
    if (v !== undefined && !(/^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v)) && shift(v, 0) === v)) throw usage(`--${name} must be a date like 2026-01-31, got ${v}`);
  }
  o.lastFinal = shift(new Date().toISOString().slice(0, 10), -LAG_DAYS);
  o.end ??= o.lastFinal;
  o.start ??= shift(o.end, 1 - o.days);
  if (o.start > o.end) throw usage("--start is after --end");
  if (o.country && !/^[a-z]{3}$/i.test(o.country)) throw usage("--country must be a three-letter ISO code such as gbr or usa");
  o.country = o.country?.toLowerCase();
  try {
    o.brand = o.brand && new RegExp(o.brand, "iu");
  } catch (err) {
    throw usage(`--brand: ${err.message}`);
  }
  return o;
}

// ---- join ----------------------------------------------------------------------------------------------------------

const round = (n, digits = 2) => Number(n.toFixed(digits));
const isTop = (position) => round(position, 9) <= TOP_POSITION; // 9 digits: only floating-point error is rounded away
const normalise = (q) => String(q).normalize("NFKC").toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, " ").trim();

// One entry per normalised query with the listed columns summed; `weigh` adds a column multiplied by impressions.
function sumBy(rows, column, sums, weigh) {
  const out = new Map();
  for (const row of rows) {
    const key = normalise(row[column]);
    if (!out.has(key)) out.set(key, Object.fromEntries([...sums, "weighted"].map((s) => [s, 0])));
    const entry = out.get(key);
    for (const s of sums) entry[s] += row[s];
    if (weigh) entry.weighted += row[weigh] * row.impressions;
  }
  return out;
}

const GROUPS = {
  paid_with_organic_top_3: `Ads showed, and average organic position ${TOP_POSITION} or better. Candidates for a test: lower or pause ads on a few of these for a set time, keep the rest as a control, and compare total clicks and conversions, not only paid ones.`,
  paid_with_weaker_organic: `Ads showed, and average organic position weaker than ${TOP_POSITION}. Test organic improvements before testing lower bids.`,
  paid_not_seen_in_search_console: "Ads showed, and not seen in the Search Console rows read. The site may still rank for it: see limits.",
  organic_not_seen_in_paid: "Seen in Search Console, and not seen in the search terms read. Candidates for a test of new keywords; ads may already show through Performance Max.",
};

// Values stay unrounded here, so that sums and groups are exact; present() rounds what is printed.
function groupQueries(ads, gsc, brand) {
  const paid = sumBy(ads.rows, "search_term", ["cost", "conversions", "clicks", "impressions"]);
  const organic = sumBy(gsc.rows, "query", ["clicks", "impressions"], "position");
  const groups = Object.fromEntries(Object.keys(GROUPS).map((g) => [g, []]));
  for (const query of new Set([...paid.keys(), ...organic.keys()])) {
    const p = paid.get(query);
    const o = organic.get(query);
    const position = o ? o.weighted / o.impressions : null;
    const group = !p ? "organic_not_seen_in_paid" : !o ? "paid_not_seen_in_search_console" : isTop(position) ? "paid_with_organic_top_3" : "paid_with_weaker_organic";
    groups[group].push({
      query,
      ...(brand && { brand: brand.test(query) }),
      cost: p?.cost ?? null,
      conversions: p?.conversions ?? null,
      paid_clicks: p?.clicks ?? null,
      organic_clicks: o?.clicks ?? null,
      organic_impressions: o?.impressions ?? null,
      organic_position: position,
    });
  }
  return groups;
}

const printed = (row) => ({
  ...row,
  cost: row.cost === null ? null : round(row.cost),
  conversions: row.conversions === null ? null : round(row.conversions),
  organic_position: row.organic_position === null ? null : round(row.organic_position, 1),
});

function present([name, rows], { top, brand }) {
  const paid = name !== "organic_not_seen_in_paid";
  const organic = name !== "paid_not_seen_in_search_console";
  const sums = (part) => {
    const sum = (column) => round(part.reduce((n, r) => n + r[column], 0));
    return {
      queries: part.length,
      ...(paid && { cost: sum("cost"), conversions: sum("conversions"), paid_clicks: sum("paid_clicks") }),
      ...(organic && { organic_clicks: sum("organic_clicks") }),
    };
  };
  rows.sort((a, b) => b.cost - a.cost || b.organic_clicks - a.organic_clicks);
  return [name, {
    meaning: GROUPS[name],
    ...sums(rows),
    ...(brand && { brand: sums(rows.filter((r) => r.brand)), non_brand: sums(rows.filter((r) => !r.brand)) }),
    rows_shown: Math.min(top, rows.length),
    rows: rows.slice(0, top).map(printed),
  }];
}

// ---- main ----------------------------------------------------------------------------------------------------------

function warningsFor(o, ads, gsc) {
  const w = [];
  if (ads.more) w.push(`Google Ads was cut off at ${ads.rows.length} rows${ads.total ? ` of ${ads.total}` : ""}, highest cost first: paid sums are too low, and a query under organic_not_seen_in_paid may have shown ads. Raise --limit.`);
  if (gsc.more) w.push(`Search Console was cut off at ${gsc.rows.length} rows, most clicks first: a query under paid_not_seen_in_search_console may well have an organic position. Raise --limit.`);
  if (!ads.rows.length) w.push("Google Ads returned 0 search terms for these dates. An account that only runs Performance Max looks like this.");
  if (!gsc.rows.length) w.push("Search Console returned 0 queries for these dates and this country filter.");
  if (o.end > o.lastFinal) w.push(`Search Console has final data up to about ${o.lastFinal}, so its side probably covers fewer days than Google Ads. End on that date or earlier.`);
  return w;
}

const limitsFor = (country) => [
  country
    ? `Not like for like unless the campaigns target only ${country}: Search Console is limited to ${country}, Google Ads is not.`
    : "Not like for like if the campaigns target only some countries: Search Console covers every country here. Use --country for a one-country account.",
  "Google Ads leaves Performance Max search terms out of this report, and does not report search terms with too little activity.",
  "Search Console hides rare (anonymised) queries, so 'not seen' does not mean the site has no organic result.",
  "Search Console returns top rows only, not every row, so queries can be missing on a large site even when nothing was cut off here.",
  "Position is an average over devices, places and days, not a rank anyone saw.",
  "Overlap does not prove incrementality: only a controlled test shows whether organic clicks replace paid ones.",
  "Cost is in the Google Ads account's currency. Days follow the account's time zone in Google Ads and Pacific time in Search Console.",
];

function main(argv) {
  const o = options(argv);
  if (o.help) return HELP;
  Object.keys(CLIS).forEach(checkCli);
  const shared = ["--start", o.start, "--end", o.end, "--limit", String(o.limit)];
  const ads = read("google-ads-axi", ["search-terms", o.customer, ...shared, "--full", "--fields", "search_term_view.search_term,metrics.impressions,metrics.clicks,metrics.cost_micros,metrics.conversions"]);
  const gsc = read("gsc-axi", ["top-queries", o.site, ...shared, ...(o.country ? ["--filter", `country equals ${o.country}`] : [])]);
  return `${JSON.stringify({
    start: o.start,
    end: o.end,
    row_limit_per_side: o.limit,
    google_ads: { customer: ads.customer, rows_read: ads.rows.length, more: ads.more, total: ads.total },
    search_console: { site: gsc.site, country: o.country ?? "all", rows_read: gsc.rows.length, more: gsc.more },
    warnings: warningsFor(o, ads, gsc),
    limits: limitsFor(o.country),
    groups: Object.fromEntries(Object.entries(groupQueries(ads, gsc, o.brand)).map((g) => present(g, o))),
  }, null, 2)}\n`;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(main(process.argv.slice(2)));
  } catch (err) {
    if (!(err instanceof Stop)) throw err;
    process.stderr.write(`error: ${[err.message, ...(err.help ?? [])].join("\n  ")}\n`);
    process.exitCode = err.exitCode;
  }
}
