// gsec-axi: an AXI for the Google Search Console API: performance (Search Analytics) with ready-made SEO reports,
// URL inspection, sites and sitemaps. Reads run freely; the few writes (add a site, submit a sitemap) need --yes.
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AxiError, runAxiCli } from "axi-sdk-js";
import { jsonOptions, rowsDoc, wantsJson } from "./json.js";
import { VERSION } from "./version.js";

const BIN = "gsec-axi";
const BASE = "https://searchconsole.googleapis.com";
const SCOPE_READ = "https://www.googleapis.com/auth/webmasters.readonly";
const SCOPE_WRITE = "https://www.googleapis.com/auth/webmasters";
const DEFAULT_LIMIT = 50;
const PAGE = 25000; // the API's row cap per request
const LAG_DAYS = 3; // final data trails by about three days
const RETRYABLE = new Set([429, 500, 502, 503, 504]);
const DIMENSIONS = ["query", "page", "country", "device", "date", "searchAppearance"];
const OPERATORS = { equals: "equals", "!equals": "notEquals", contains: "contains", "!contains": "notContains", regex: "includingRegex", "!regex": "excludingRegex" };
const TYPES = ["web", "image", "video", "news", "discover", "googleNews"];
const MANUAL_REDIRECT = "http://127.0.0.1:8765";
const CONFIG_PATH = (env) => join(env.GSC_CONFIG_DIR || join(homedir(), ".config", "gsc-axi"), "credentials.json");

// ---- auth ----------------------------------------------------------------------------------------------------------

function savedConfig(env) {
  try {
    return JSON.parse(readFileSync(CONFIG_PATH(env), "utf8"));
  } catch {
    return {};
  }
}

function authSource(env) {
  if (env.GSC_SERVICE_ACCOUNT_KEY) return { kind: "service-account", file: env.GSC_SERVICE_ACCOUNT_KEY };
  if (env.GSC_OAUTH_TOKEN) return { kind: "oauth-user", file: env.GSC_OAUTH_TOKEN };
  if (savedConfig(env).refresh_token) return { kind: "oauth-user", file: CONFIG_PATH(env) };
  return { kind: "adc" };
}

async function googleToken(env, write = false) {
  const { GoogleAuth, UserRefreshClient } = await import("google-auth-library");
  const src = authSource(env);
  const scopes = [write ? SCOPE_WRITE : SCOPE_READ];
  try {
    if (src.kind === "oauth-user") {
      const c = JSON.parse(readFileSync(src.file, "utf8"));
      return (await new UserRefreshClient(c.client_id, c.client_secret, c.refresh_token).getAccessToken()).token;
    }
    const auth = new GoogleAuth(src.kind === "service-account" ? { keyFile: src.file, scopes } : { scopes });
    return (await (await auth.getClient()).getAccessToken()).token;
  } catch (err) {
    throw new AxiError(`no usable Google credentials (${src.kind}${src.file ? `: ${src.file}` : ""}): ${err.message}`, "AUTH_ERROR", [
      `Run \`${BIN} auth login --client-id <id> --client-secret <secret>\``,
      "or set GSC_SERVICE_ACCOUNT_KEY=<service-account.json> (add the service account as a user of the property)",
    ]);
  }
}

// ---- HTTP ----------------------------------------------------------------------------------------------------------

async function request(ctx, method, path, body, { write = false } = {}) {
  const token = await ctx.getToken(ctx.env, write);
  const url = `${BASE}/${path}`;
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await ctx.fetchImpl(url, {
        method,
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (err) {
      if (attempt < 3) {
        await ctx.sleep(2 ** attempt * 1000);
        continue;
      }
      throw new AxiError(`could not reach the Search Console API: ${err.message}`, "NETWORK_ERROR", ["Check the connection and retry"]);
    }
    if (RETRYABLE.has(res.status) && attempt < 4) {
      const wait = Number(res.headers?.get?.("retry-after")) || Math.min(2 ** attempt, 30);
      process.stderr.write(`retry ${attempt + 1}: HTTP ${res.status}, waiting ${wait}s\n`);
      await ctx.sleep(wait * 1000);
      continue;
    }
    const text = res.status === 204 ? "" : await res.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text.slice(0, 300) };
    }
    if (res.ok) return data;
    const msg = data.error?.message || text.slice(0, 300) || `HTTP ${res.status}`;
    const help = [];
    if (res.status === 401) help.push(`Credentials were rejected: run \`${BIN} auth login\` again`);
    if (res.status === 403) help.push(write ? `Writes need the full scope: run \`${BIN} auth login --write\`` : `The signed-in account has no access to this property: run \`${BIN} sites\` to see the ones it has`);
    if (res.status === 400) help.push(`Check the dates (YYYY-MM-DD), dimensions and filters: \`${BIN} query --help\``);
    throw new AxiError(`Search Console API ${res.status}: ${msg}`, `HTTP_${res.status}`, help);
  }
}

// ---- arguments -----------------------------------------------------------------------------------------------------

const COMMON = { full: "boolean" };
const RANGE = { start: "string", end: "string", days: "string", type: "string", "data-state": "string", filter: "list", limit: "string" };

function parseArgs(args, valid, where) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith("--")) {
      positional.push(a);
      continue;
    }
    let [name, value] = a.slice(2).split(/=(.*)/s, 2);
    if (!valid[name]) {
      throw new AxiError(`unknown flag --${name} for \`${where}\``, "VALIDATION_ERROR", [`valid flags: ${Object.keys(valid).map((f) => `--${f}`).join(", ")}`, `Run \`${BIN} ${where} --help\``]);
    }
    if (valid[name] === "boolean") value = value ?? "true";
    else if (value === undefined) value = args[++i];
    if (value === undefined) throw new AxiError(`--${name} needs a value`, "VALIDATION_ERROR", [`Run \`${BIN} ${where} --help\``]);
    if (valid[name] === "list") (flags[name] ??= []).push(value);
    else flags[name] = value;
  }
  return { flags, positional };
}

const iso = (d) => d.toISOString().slice(0, 10);
const shift = (date, days) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return iso(d);
};
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function range(flags, now = new Date()) {
  const days = Number(flags.days ?? 28);
  if (!Number.isInteger(days) || days < 1 || days > 480) throw new AxiError("--days must be 1-480", "VALIDATION_ERROR");
  const end = flags.end ?? iso(new Date(now.getTime() - LAG_DAYS * 864e5));
  const start = flags.start ?? shift(end, -(days - 1));
  for (const [k, v] of [["start", start], ["end", end]]) if (!DATE.test(v)) throw new AxiError(`--${k} must be YYYY-MM-DD, got \`${v}\``, "VALIDATION_ERROR");
  if (start > end) throw new AxiError("--start is after --end", "VALIDATION_ERROR");
  return { start, end };
}

// --filter "query contains buy" | "page !contains /blog/" | "country equals gbr" | "query regex ^how"
function parseFilters(list = []) {
  return list.map((f) => {
    const m = String(f).match(/^(\S+)\s+(\S+)\s+([\s\S]+)$/);
    if (!m || !DIMENSIONS.includes(m[1]) || !OPERATORS[m[2]]) {
      throw new AxiError(`bad --filter \`${f}\``, "VALIDATION_ERROR", [
        `Write "<dimension> <operator> <value>": dimensions ${DIMENSIONS.join("|")}, operators ${Object.keys(OPERATORS).join("|")}`,
        `e.g. --filter "query contains shoes" --filter "country equals gbr"`,
      ]);
    }
    return { dimension: m[1], operator: OPERATORS[m[2]], expression: m[3] };
  });
}

function baseBody(flags) {
  const { start, end } = range(flags);
  const type = flags.type ?? "web";
  if (!TYPES.includes(type)) throw new AxiError(`--type must be one of: ${TYPES.join(", ")}`, "VALIDATION_ERROR");
  const state = flags["data-state"] ?? "final";
  if (!["final", "all"].includes(state)) throw new AxiError("--data-state must be final or all", "VALIDATION_ERROR");
  const body = { startDate: start, endDate: end, type, dataState: state };
  const filters = parseFilters(flags.filter);
  if (filters.length) body.dimensionFilterGroups = [{ groupType: "and", filters }];
  return body;
}

function limitOf(flags, fallback = DEFAULT_LIMIT) {
  const n = Number(flags.limit ?? fallback);
  if (!Number.isInteger(n) || n < 1) throw new AxiError("--limit must be a positive integer", "VALIDATION_ERROR");
  return n;
}

// ---- sites ---------------------------------------------------------------------------------------------------------

async function listSites(ctx) {
  return (await request(ctx, "GET", "webmasters/v3/sites")).siteEntry ?? [];
}

// A property is `sc-domain:example.com` or a URL prefix (`https://example.com/`); a bare domain is matched against
// the properties the account can see.
async function resolveSite(ctx, arg) {
  const site = arg || ctx.env.GSC_SITE;
  if (!site) throw new AxiError("no property given", "VALIDATION_ERROR", [`Pass the property first (e.g. \`sc-domain:example.com\`) or set GSC_SITE; run \`${BIN} sites\` to list them`]);
  if (/^(sc-domain:|https?:\/\/)/.test(site)) return site;
  const bare = site.replace(/^www\./, "").replace(/\/$/, "");
  const sites = (await listSites(ctx)).map((s) => s.siteUrl);
  const found = [`sc-domain:${bare}`, `https://${bare}/`, `https://www.${bare}/`, `http://${bare}/`, `http://www.${bare}/`].find((c) => sites.includes(c));
  if (!found) throw new AxiError(`no property matches \`${site}\``, "VALIDATION_ERROR", [`properties: ${sites.join(", ") || "none for this account"}`]);
  return found;
}

const sitePath = (site) => `webmasters/v3/sites/${encodeURIComponent(site)}`;

// ---- search analytics ----------------------------------------------------------------------------------------------

const round = (n, d) => Math.round(n * 10 ** d) / 10 ** d;
const shapeRow = (dims, r) => ({
  ...Object.fromEntries(dims.map((d, i) => [d, r.keys?.[i]])),
  clicks: r.clicks,
  impressions: r.impressions,
  ctr: `${round((r.ctr ?? 0) * 100, 2)}%`,
  position: round(r.position ?? 0, 1),
});

async function analytics(ctx, site, body, limit) {
  const rows = [];
  for (let startRow = 0; rows.length < limit; startRow += PAGE) {
    const rowLimit = Math.min(PAGE, limit - rows.length);
    const data = await request(ctx, "POST", `${sitePath(site)}/searchAnalytics/query`, { ...body, rowLimit, startRow });
    const got = data.rows ?? [];
    rows.push(...got);
    if (got.length < rowLimit) break;
  }
  return rows;
}

async function totals(ctx, site, body) {
  const [t] = await analytics(ctx, site, { ...body, dimensions: [] }, 1);
  return t ? shapeRow([], t) : { clicks: 0, impressions: 0, ctr: "0%", position: 0 };
}

function hintsFor(where, site, flags, more, limit) {
  const help = [];
  if (more) help.push(`Run \`${BIN} ${where} ${site} --limit ${limit * 4}\` for more rows`);
  if (!flags.filter) help.push(`Narrow with --filter "query contains <text>" or --filter "page contains /blog/"`);
  return help;
}

async function performance(ctx, where, args, { dims, order = "clicks", extra = {}, describe }) {
  const valid = { ...COMMON, ...RANGE, json: "boolean", ...extra };
  const { flags, positional } = parseArgs(args, valid, where);
  const siteArg = positional.shift();
  const body = baseBody(flags);
  const limit = limitOf(flags);
  const d = flags.dimensions ? flags.dimensions.split(",") : dims(positional, body);
  for (const x of d) if (!DIMENSIONS.includes(x)) throw new AxiError(`unknown dimension \`${x}\``, "VALIDATION_ERROR", [`dimensions: ${DIMENSIONS.join(", ")}`]);
  if (positional.length) throw new AxiError(`unexpected argument: ${positional.join(" ")}`, "VALIDATION_ERROR", [`Run \`${BIN} ${where} --help\``]);
  const site = await resolveSite(ctx, siteArg);
  // JSON states whether more rows exist, so it asks for one row past the limit; TOON says they may.
  const got = await analytics(ctx, site, { ...body, dimensions: d }, ctx.json ? limit + 1 : limit);
  const more = ctx.json ? got.length > limit : got.length >= limit;
  const rows = got.slice(0, limit).map((r) => shapeRow(d, r));
  if (d[0] !== "date") rows.sort((a, b) => b[flags["order-by"] ?? order] - a[flags["order-by"] ?? order] || 0);
  const out = { site, range: `${body.startDate} to ${body.endDate} (${body.type}, ${body.dataState} data)` };
  if (describe) out.report = describe;
  out.totals = await totals(ctx, site, body);
  if (!rows.length) {
    out.rows = `0 rows for ${site} in this range${flags.filter ? " with these filters" : ""}`;
    return ctx.json ? rowsDoc(out, "rows", { more }) : out;
  }
  out.count = more ? `${rows.length} (limit; more may exist)` : rows.length;
  out.rows = rows;
  out.help = hintsFor(where, site, flags, more, limit);
  return ctx.json ? rowsDoc(out, "rows", { more }) : out;
}

// ---- derived reports -----------------------------------------------------------------------------------------------

async function compare(ctx, args) {
  const where = "compare";
  const { flags, positional } = parseArgs(args, { ...COMMON, ...RANGE, by: "string" }, where);
  const by = flags.by ?? "query";
  if (!DIMENSIONS.includes(by)) throw new AxiError(`--by must be one of: ${DIMENSIONS.join(", ")}`, "VALIDATION_ERROR");
  const cur = baseBody(flags);
  const site = await resolveSite(ctx, positional.shift());
  const len = Math.round((Date.parse(cur.endDate) - Date.parse(cur.startDate)) / 864e5) + 1;
  const prev = { ...cur, endDate: shift(cur.startDate, -1), startDate: shift(cur.startDate, -len) };
  const [a, b, ta, tb] = await Promise.all([
    analytics(ctx, site, { ...cur, dimensions: [by] }, 5000),
    analytics(ctx, site, { ...prev, dimensions: [by] }, 5000),
    totals(ctx, site, cur),
    totals(ctx, site, prev),
  ]);
  const before = new Map(b.map((r) => [r.keys[0], r]));
  const keys = new Set([...a.map((r) => r.keys[0]), ...before.keys()]);
  const now = new Map(a.map((r) => [r.keys[0], r]));
  const rows = [...keys].map((k) => {
    const x = now.get(k) ?? { clicks: 0, impressions: 0, position: 0 };
    const y = before.get(k) ?? { clicks: 0, impressions: 0, position: 0 };
    return { [by]: k, clicks: x.clicks, clicks_change: x.clicks - y.clicks, impressions_change: x.impressions - y.impressions, position: round(x.position, 1), position_change: x.position && y.position ? round(y.position - x.position, 1) : null };
  });
  rows.sort((p, q) => Math.abs(q.clicks_change) - Math.abs(p.clicks_change));
  const limit = limitOf(flags);
  return {
    site,
    current: `${cur.startDate} to ${cur.endDate}`,
    previous: `${prev.startDate} to ${prev.endDate}`,
    totals: { clicks: `${ta.clicks} (${ta.clicks - tb.clicks >= 0 ? "+" : ""}${ta.clicks - tb.clicks})`, impressions: `${ta.impressions} (${ta.impressions - tb.impressions >= 0 ? "+" : ""}${ta.impressions - tb.impressions})` },
    note: "position_change > 0 means the average position improved",
    count: rows.length > limit ? `${limit} of ${rows.length} changed ${by} values, largest click change first` : rows.length,
    rows: rows.length ? rows.slice(0, limit) : `0 ${by} values with data in either period`,
  };
}

async function opportunities(ctx, args) {
  const where = "opportunities";
  const { flags, positional } = parseArgs(args, { ...COMMON, ...RANGE, "min-impressions": "string", positions: "string" }, where);
  const body = baseBody(flags);
  const site = await resolveSite(ctx, positional.shift());
  const [lo, hi] = String(flags.positions ?? "5-20").split("-").map(Number);
  const minImp = Number(flags["min-impressions"] ?? 100);
  if (!(lo >= 1 && hi >= lo) || !(minImp >= 0)) throw new AxiError("--positions must be like 5-20 and --min-impressions a number", "VALIDATION_ERROR");
  const rows = (await analytics(ctx, site, { ...body, dimensions: ["query", "page"] }, 25000))
    .filter((r) => r.position >= lo && r.position <= hi && r.impressions >= minImp)
    .sort((a, b) => b.impressions - a.impressions)
    .map((r) => shapeRow(["query", "page"], r));
  const limit = limitOf(flags);
  return {
    site,
    range: `${body.startDate} to ${body.endDate}`,
    report: `query + page pairs ranking ${lo}-${hi} with at least ${minImp} impressions: the closest wins, most impressions first`,
    count: rows.length > limit ? `${limit} of ${rows.length}` : rows.length,
    rows: rows.length ? rows.slice(0, limit) : `0 pairs ranking ${lo}-${hi} with ${minImp}+ impressions`,
    help: rows.length ? [`Run \`${BIN} page-queries ${site} <page>\` to see everything one page ranks for`] : [`Lower --min-impressions or widen --positions`],
  };
}

async function lowCtr(ctx, args) {
  const where = "low-ctr";
  const { flags, positional } = parseArgs(args, { ...COMMON, ...RANGE, "min-impressions": "string" }, where);
  const body = baseBody(flags);
  const site = await resolveSite(ctx, positional.shift());
  const minImp = Number(flags["min-impressions"] ?? 200);
  const all = await analytics(ctx, site, { ...body, dimensions: ["query"] }, 25000);
  // the site's own median CTR per rounded position: no industry curve assumed
  const byPos = new Map();
  for (const r of all) if (r.impressions >= minImp) (byPos.get(Math.round(r.position)) ?? byPos.set(Math.round(r.position), []).get(Math.round(r.position))).push(r.ctr);
  const median = new Map([...byPos].map(([p, v]) => [p, v.sort((a, b) => a - b)[Math.floor(v.length / 2)]]));
  const rows = all
    .filter((r) => r.impressions >= minImp && byPos.get(Math.round(r.position))?.length >= 3 && r.ctr < median.get(Math.round(r.position)) / 2)
    .sort((a, b) => b.impressions - a.impressions)
    .map((r) => ({ ...shapeRow(["query"], r), site_median_ctr_at_position: `${round(median.get(Math.round(r.position)) * 100, 2)}%` }));
  const limit = limitOf(flags);
  return {
    site,
    range: `${body.startDate} to ${body.endDate}`,
    report: `queries with ${minImp}+ impressions whose CTR is under half this site's median CTR at the same position (titles and snippets to rewrite)`,
    count: rows.length > limit ? `${limit} of ${rows.length}` : rows.length,
    rows: rows.length ? rows.slice(0, limit) : `0 queries well below the site's median CTR for their position`,
  };
}

async function cannibalization(ctx, args) {
  const where = "cannibalization";
  const { flags, positional } = parseArgs(args, { ...COMMON, ...RANGE, "min-impressions": "string", "min-share": "string" }, where);
  const body = baseBody(flags);
  const site = await resolveSite(ctx, positional.shift());
  const minImp = Number(flags["min-impressions"] ?? 100);
  const minShare = Number(flags["min-share"] ?? 0.1);
  const groups = new Map();
  for (const r of await analytics(ctx, site, { ...body, dimensions: ["query", "page"] }, 25000)) (groups.get(r.keys[0]) ?? groups.set(r.keys[0], []).get(r.keys[0])).push(r);
  const rows = [];
  for (const [query, rs] of groups) {
    const imp = rs.reduce((s, r) => s + r.impressions, 0);
    const pages = rs.filter((r) => r.impressions / imp >= minShare);
    if (imp >= minImp && pages.length >= 2) {
      rows.push({ query, impressions: imp, pages: pages.length, competing: pages.sort((a, b) => b.impressions - a.impressions).map((r) => `${r.keys[1]} (pos ${round(r.position, 1)}, ${Math.round((r.impressions / imp) * 100)}%)`).join(" | ") });
    }
  }
  rows.sort((a, b) => b.impressions - a.impressions);
  const limit = limitOf(flags);
  return {
    site,
    range: `${body.startDate} to ${body.endDate}`,
    report: `queries where 2+ pages each take at least ${minShare * 100}% of the impressions`,
    count: rows.length > limit ? `${limit} of ${rows.length}` : rows.length,
    rows: rows.length ? rows.slice(0, limit) : "0 queries split across competing pages",
  };
}

// ---- URL inspection, sites, sitemaps -------------------------------------------------------------------------------

async function inspect(ctx, args) {
  const { flags, positional } = parseArgs(args, { ...COMMON, language: "string" }, "inspect");
  const site = await resolveSite(ctx, positional.shift());
  if (!positional.length) throw new AxiError("pass at least one URL to inspect", "VALIDATION_ERROR", [`${BIN} inspect sc-domain:example.com https://example.com/page`]);
  const rows = [];
  for (const url of positional) {
    const data = await request(ctx, "POST", "v1/urlInspection/index:inspect", { inspectionUrl: url, siteUrl: site, languageCode: flags.language ?? "en-US" });
    const r = data.inspectionResult ?? {};
    const idx = r.indexStatusResult ?? {};
    const row = {
      url,
      verdict: idx.verdict,
      coverage: idx.coverageState,
      indexing: idx.indexingState,
      last_crawl: idx.lastCrawlTime,
      google_canonical: idx.googleCanonical,
      user_canonical: idx.userCanonical,
      robots: idx.robotsTxtState,
      fetch: idx.pageFetchState,
      mobile: r.mobileUsabilityResult?.verdict,
      rich_results: r.richResultsResult?.verdict,
    };
    if (flags.full) row.raw = r;
    rows.push(row);
  }
  const out = { site, count: rows.length, inspected: rows };
  const bad = rows.filter((r) => r.verdict && r.verdict !== "PASS");
  if (bad.length) out.help = [`${bad.length} URL(s) not passing; add --full for the whole inspection result`];
  return out;
}

async function sites(ctx, args) {
  if (args.includes("--help")) return { command: "sites", usage: `${BIN} sites`, description: "Properties the account can see, with its permission level" };
  parseArgs(args, {}, "sites");
  const list = await listSites(ctx);
  if (!list.length) return { sites: "0 properties for this account", help: ["Add the account as a user in Search Console, or check which Google account is signed in"] };
  return { count: list.length, sites: list.map((s) => ({ site: s.siteUrl, permission: s.permissionLevel })), help: [`Run \`${BIN} top-queries <site>\``] };
}

async function sitemaps(ctx, args) {
  const { flags, positional } = parseArgs(args, { ...COMMON }, "sitemaps");
  const site = await resolveSite(ctx, positional.shift());
  const list = (await request(ctx, "GET", `${sitePath(site)}/sitemaps`)).sitemap ?? [];
  if (!list.length) return { site, sitemaps: "0 sitemaps submitted", help: [`Run \`${BIN} submit-sitemap ${site} <sitemap-url> --yes\``] };
  return {
    site,
    count: list.length,
    sitemaps: list.map((s) => ({ path: s.path, last_downloaded: s.lastDownloaded, errors: Number(s.errors ?? 0), warnings: Number(s.warnings ?? 0), submitted: (s.contents ?? []).reduce((n, c) => n + Number(c.submitted ?? 0), 0), pending: !!s.isPending, ...(flags.full ? { raw: s } : {}) })),
  };
}

async function write(ctx, args, where, build) {
  const { flags, positional } = parseArgs(args, { yes: "boolean", "dry-run": "boolean" }, where);
  const req = await build(positional);
  const preview = { method: req.method, url: `${BASE}/${req.path}` };
  if (flags["dry-run"]) return { "dry-run": preview, help: ["Run the same command with --yes to send it"] };
  if (!flags.yes) throw new AxiError(`\`${where}\` is a write: add --yes to send it`, "VALIDATION_ERROR", [`would send: ${preview.method} ${preview.url}`]);
  await request(ctx, req.method, req.path, undefined, { write: true });
  return { done: where, ...preview };
}

const writes = {
  "submit-sitemap": (ctx, a) =>
    write(ctx, a, "submit-sitemap", async ([s, feed]) => {
      if (!feed) throw new AxiError("usage: submit-sitemap <site> <sitemap-url>", "VALIDATION_ERROR");
      return { method: "PUT", path: `${sitePath(await resolveSite(ctx, s))}/sitemaps/${encodeURIComponent(feed)}` };
    }),
  "delete-sitemap": (ctx, a) =>
    write(ctx, a, "delete-sitemap", async ([s, feed]) => {
      if (!feed) throw new AxiError("usage: delete-sitemap <site> <sitemap-url>", "VALIDATION_ERROR");
      return { method: "DELETE", path: `${sitePath(await resolveSite(ctx, s))}/sitemaps/${encodeURIComponent(feed)}` };
    }),
  "add-site": (ctx, a) =>
    write(ctx, a, "add-site", async ([s]) => {
      if (!s || !/^(sc-domain:|https?:\/\/)/.test(s)) throw new AxiError("usage: add-site <sc-domain:example.com | https://example.com/>", "VALIDATION_ERROR");
      return { method: "PUT", path: sitePath(s) };
    }),
};

// ---- auth commands -------------------------------------------------------------------------------------------------

async function login(env, flags) {
  const saved = savedConfig(env);
  const clientId = flags["client-id"] || env.GSC_CLIENT_ID || saved.client_id;
  const clientSecret = flags["client-secret"] || env.GSC_CLIENT_SECRET || saved.client_secret;
  if (!clientId || !clientSecret) {
    throw new AxiError("--client-id and --client-secret (or GSC_CLIENT_ID and GSC_CLIENT_SECRET) are required", "VALIDATION_ERROR", [
      "Create them: Google Cloud Console → APIs & Services → Credentials → OAuth client ID → Desktop app; enable the Search Console API in the same project",
    ]);
  }
  const { OAuth2Client } = await import("google-auth-library");
  const scope = [flags.write ? SCOPE_WRITE : SCOPE_READ];
  // Two-step sign-in for machines without a browser: --manual prints the link; after signing in elsewhere the
  // browser fails to load 127.0.0.1 (expected), and --code takes the URL from its address bar.
  if (flags.manual || flags.code) {
    const client = new OAuth2Client(clientId, clientSecret, MANUAL_REDIRECT);
    if (flags.manual) {
      return {
        step: "1 of 2: open this link on any device and sign in",
        url: client.generateAuthUrl({ access_type: "offline", prompt: "consent", scope }),
        help: [`The browser then fails to open 127.0.0.1: that is expected. Copy the URL from its address bar and run \`${BIN} auth login --code "<that url>"\``],
      };
    }
    const code = /^https?:/.test(flags.code) ? new URL(flags.code).searchParams.get("code") : flags.code;
    if (!code) throw new AxiError("no code found in --code", "VALIDATION_ERROR", ["Paste the whole URL from the address bar after signing in"]);
    return saveLogin(env, clientId, clientSecret, (await client.getToken(code)).tokens, flags.write);
  }
  const http = await import("node:http");
  const { exec } = await import("node:child_process");
  const server = http.createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const redirect = `http://127.0.0.1:${server.address().port}`;
  const client = new OAuth2Client(clientId, clientSecret, redirect);
  const url = client.generateAuthUrl({ access_type: "offline", prompt: "consent", scope });
  process.stderr.write(`Opening the browser to sign in. If it does not open, visit:\n${url}\n`);
  exec(process.platform === "win32" ? `start "" "${url}"` : process.platform === "darwin" ? `open "${url}"` : `xdg-open "${url}"`, () => {});
  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new AxiError("timed out waiting for the browser sign-in (5 min)", "AUTH_ERROR", ["Run the login again"])), 300000);
    server.on("request", (req, res) => {
      const q = new URL(req.url, redirect).searchParams;
      res.end(q.get("code") ? "Signed in. You can close this tab." : "Sign-in failed. You can close this tab.");
      clearTimeout(timer);
      q.get("code") ? resolve(q.get("code")) : reject(new AxiError(`sign-in failed: ${q.get("error") ?? "no code"}`, "AUTH_ERROR"));
    });
  }).finally(() => server.close());
  return saveLogin(env, clientId, clientSecret, (await client.getToken(code)).tokens, flags.write);
}

function saveLogin(env, clientId, clientSecret, tokens, write) {
  if (!tokens.refresh_token) throw new AxiError("Google returned no refresh token", "AUTH_ERROR", ["Remove the app's access at https://myaccount.google.com/permissions and log in again"]);
  const file = CONFIG_PATH(env);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, JSON.stringify({ type: "authorized_user", client_id: clientId, client_secret: clientSecret, refresh_token: tokens.refresh_token, scopes: [write ? SCOPE_WRITE : SCOPE_READ] }, null, 2));
  try {
    chmodSync(file, 0o600);
  } catch {}
  return { login: "saved", file, scope: write ? "read and write" : "read-only", help: [`Run \`${BIN}\` to see your properties`] };
}

async function auth(ctx, args) {
  const [sub, ...rest] = args;
  if (sub === "login") {
    if (rest.includes("--help")) return { command: "auth login", usage: `${BIN} auth login [--client-id <id> --client-secret <secret>] [--write] [--manual | --code <url>]`, description: "Browser OAuth with a Desktop-app client (or GSC_CLIENT_ID/GSC_CLIENT_SECRET); read-only unless --write. No browser here: --manual prints a link to open anywhere, then --code takes the URL you land on" };
    const { flags } = parseArgs(rest, { "client-id": "string", "client-secret": "string", write: "boolean", manual: "boolean", code: "string" }, "auth login");
    return login(ctx.env, flags);
  }
  if (!sub || sub === "status") {
    const src = authSource(ctx.env);
    return { auth: `${src.kind}${src.file ? ` (${src.file})` : ""}`, default_site: ctx.env.GSC_SITE ?? "none (set GSC_SITE to skip the property argument)" };
  }
  throw new AxiError(`unknown auth command \`${sub}\``, "VALIDATION_ERROR", [`Run \`${BIN} auth status\` or \`${BIN} auth login --help\``]);
}

// ---- command table, help, home, main -------------------------------------------------------------------------------

const RANGE_HELP = {
  "--start / --end": `YYYY-MM-DD (default: the ${28} days ending ${LAG_DAYS} days ago)`,
  "--days": "length of the default range (default 28)",
  "--type": `${TYPES.join("|")} (default web)`,
  "--data-state": "final|all (all adds fresh, partial data)",
  "--filter": `"<dimension> <operator> <value>", repeatable; operators ${Object.keys(OPERATORS).join("|")}`,
  "--limit": `rows (default ${DEFAULT_LIMIT})`,
};
const REPORTS = {
  query: { description: "Search Analytics with any dimensions", dims: () => ["query"], extra: { dimensions: "string", "order-by": "string" }, example: `--dimensions query,page --filter "country equals gbr"` },
  "top-queries": { description: "Queries by clicks", dims: () => ["query"] },
  "top-pages": { description: "Pages by clicks", dims: () => ["page"] },
  countries: { description: "Countries by clicks", dims: () => ["country"] },
  devices: { description: "Desktop, mobile, tablet", dims: () => ["device"] },
  dates: { description: "Daily trend", dims: () => ["date"] },
  appearance: { description: "Search appearance (rich results, video, …)", dims: () => ["searchAppearance"] },
  "page-queries": {
    description: "Everything one page ranks for",
    positional: "<page-url>",
    dims: (pos, body) => {
      const page = pos.shift();
      if (!page) throw new AxiError("pass the page URL after the property", "VALIDATION_ERROR");
      (body.dimensionFilterGroups ??= [{ groupType: "and", filters: [] }])[0].filters.push({ dimension: "page", operator: "equals", expression: page });
      return ["query"];
    },
  },
  "query-pages": {
    description: "Every page that ranks for one query",
    positional: "<query>",
    dims: (pos, body) => {
      const q = pos.shift();
      if (!q) throw new AxiError("pass the query after the property", "VALIDATION_ERROR");
      (body.dimensionFilterGroups ??= [{ groupType: "and", filters: [] }])[0].filters.push({ dimension: "query", operator: "equals", expression: q });
      return ["page"];
    },
  },
};
const DERIVED = {
  compare: { run: compare, description: "This period against the one before it, by query (or --by page|country|device): biggest click changes", flags: { "--by": "query|page|country|device|… (default query)" } },
  opportunities: { run: opportunities, description: "Striking distance: query + page pairs at positions 5-20 with real impressions", flags: { "--positions": "default 5-20", "--min-impressions": "default 100" } },
  "low-ctr": { run: lowCtr, description: "Queries whose CTR is far below this site's own median at that position", flags: { "--min-impressions": "default 200" } },
  cannibalization: { run: cannibalization, description: "Queries split across two or more of your pages", flags: { "--min-impressions": "default 100", "--min-share": "share each page must hold (default 0.1)" } },
};
const OTHER_HELP = {
  inspect: { usage: `${BIN} inspect <site> <url> [<url>…] [--language en-US] [--full]`, description: "URL Inspection: index verdict, coverage, last crawl, canonicals, robots, mobile, rich results (Google allows about 2,000 a day per property)" },
  sitemaps: { usage: `${BIN} sitemaps <site> [--full]`, description: "Submitted sitemaps with errors, warnings and URL counts" },
  "submit-sitemap": { usage: `${BIN} submit-sitemap <site> <sitemap-url> --yes|--dry-run`, description: "WRITE: submit a sitemap (needs `auth login --write`)" },
  "delete-sitemap": { usage: `${BIN} delete-sitemap <site> <sitemap-url> --yes|--dry-run`, description: "WRITE: remove a sitemap" },
  "add-site": { usage: `${BIN} add-site <property> --yes|--dry-run`, description: "WRITE: add a property (verification is done in Search Console)" },
};

function helpFor(name) {
  if (REPORTS[name]) {
    const r = REPORTS[name];
    return { command: name, description: r.description, usage: `${BIN} ${name} <site>${r.positional ? ` ${r.positional}` : ""} [--flag value]…`, flags: { ...RANGE_HELP, ...(r.extra ? { "--dimensions": `comma list of ${DIMENSIONS.join("|")}`, "--order-by": "clicks|impressions|position (default clicks)" } : {}), "--full": "untruncated", "--json": "JSON instead of TOON: `rows` (always an array), `count`, `more` (true when more rows exist)" }, examples: [`${BIN} ${name} sc-domain:example.com${r.positional ? (name === "page-queries" ? " https://example.com/pricing" : ' "running shoes"') : ""}`, ...(r.example ? [`${BIN} ${name} sc-domain:example.com ${r.example}`] : [`${BIN} ${name} example.com --days 90`])] };
  }
  if (DERIVED[name]) return { command: name, description: DERIVED[name].description, usage: `${BIN} ${name} <site> [--flag value]…`, flags: { ...DERIVED[name].flags, ...RANGE_HELP }, examples: [`${BIN} ${name} sc-domain:example.com`] };
  return { command: name, ...OTHER_HELP[name] };
}

async function home(ctx) {
  const src = authSource(ctx.env);
  const out = { auth: `${src.kind}${src.file ? ` (${src.file})` : ""}` };
  try {
    const list = await listSites(ctx);
    out.sites = list.length ? list.map((s) => ({ site: s.siteUrl, permission: s.permissionLevel })) : "0 properties for this account";
  } catch (err) {
    out.sites = err.message;
    out.fix = err.suggestions;
  }
  out.reports = [...Object.keys(REPORTS), ...Object.keys(DERIVED)].join(", ");
  out.help = [`Run \`${BIN} top-queries <site>\` or \`${BIN} opportunities <site>\``, `Run \`${BIN} inspect <site> <url>\` to check a URL's index status`, `Run \`${BIN} <command> --help\` for flags`];
  return out;
}

const TOP_HELP = `usage: ${BIN} <command> <site> [args] [--flag value]…      <site>: sc-domain:example.com, https://example.com/, or a bare domain
       ${BIN}                       home: auth and properties
performance: ${Object.keys(REPORTS).join(", ")}
insights:    ${Object.keys(DERIVED).join(", ")}
other:       inspect, sites, sitemaps, auth login|status
json:        --json on the performance commands prints JSON instead of TOON
writes:      submit-sitemap, delete-sitemap, add-site (need --yes; --dry-run shows the request)
auth (first match): GSC_SERVICE_ACCOUNT_KEY, GSC_OAUTH_TOKEN, ~/.config/gsc-axi/credentials.json (auth login), Application Default Credentials
env: GSC_SITE (default property), GSC_CLIENT_ID / GSC_CLIENT_SECRET (OAuth client for auth login)
`;

export async function main({ argv = process.argv.slice(2), env = process.env, fetchImpl = globalThis.fetch, getToken = googleToken, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), stdout } = {}) {
  const ctx = { env, fetchImpl, getToken, sleep, json: wantsJson(argv) };
  const wrap = (name, fn) => (args) => (args.includes("--help") ? helpFor(name) : fn(args));
  const commands = { auth: (a) => auth(ctx, a), sites: (a) => sites(ctx, a) };
  for (const [name, r] of Object.entries(REPORTS)) commands[name] = wrap(name, (a) => performance(ctx, name, a, { dims: r.dims, extra: r.extra, describe: r.description }));
  for (const [name, d] of Object.entries(DERIVED)) commands[name] = wrap(name, (a) => d.run(ctx, a));
  commands.inspect = wrap("inspect", (a) => inspect(ctx, a));
  commands.sitemaps = wrap("sitemaps", (a) => sitemaps(ctx, a));
  for (const [name, fn] of Object.entries(writes)) commands[name] = wrap(name, (a) => fn(ctx, a));
  // Shadows axi-sdk-js's own update, which installs whatever npm has under this name; this CLI is not published there.
  commands.update = () => ({ update: "from the repository, not npm", steps: ["In your clone of martech-ai-skills-and-tools: `git pull`", `Then in CLI/${BIN}: \`npm install\``] });
  await runAxiCli({
    description: "Google Search Console for agents: queries, pages, trends, striking-distance and CTR insights, URL inspection, sitemaps",
    version: VERSION,
    argv,
    stdout,
    topLevelHelp: TOP_HELP,
    home: () => home(ctx),
    commands,
    ...(ctx.json && jsonOptions(argv, commands)),
  });
}
