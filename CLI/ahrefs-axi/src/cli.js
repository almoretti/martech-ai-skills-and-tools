// ahrefs-axi: a read-only AXI for the Ahrefs API v3, generated from Ahrefs' published OpenAPI spec (src/endpoints.json).
// Shape: ahrefs-axi <tool> <endpoint> [<target|keyword…>] [--flag value]…  plus short aliases for the common reports.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AxiError, runAxiCli } from "axi-sdk-js";
import { VERSION } from "./version.js";

const SPEC = JSON.parse(readFileSync(new URL("./endpoints.json", import.meta.url), "utf8"));
const BASE = "https://api.ahrefs.com/v3";
const BIN = "ahrefs-axi";
const DEFAULT_LIMIT = 20; // the API defaults to 1000 rows, and rows cost units
const TRUNCATE = 500;
const DEFAULT_COUNTRY = "us"; // where the API requires a country, as the original ahrefs-cli did
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const POSITIONAL = ["target", "keyword", "keywords", "targets", "project_id", "report_id", "keyword_list_id", "channel_id", "post_id"];
const LOCAL_FLAGS = { full: "Show long text untruncated", "no-cache": "Skip the 24 h response cache" };

// Small default field sets for the common reports (the API requires `select`); --fields overrides.
const DEFAULT_FIELDS = {
  "site-explorer/all-backlinks": "url_from,url_to,anchor,domain_rating_source",
  "site-explorer/refdomains": "domain,domain_rating,links_to_target,first_seen",
  "site-explorer/anchors": "anchor,refdomains,links_to_target",
  "site-explorer/pages-by-backlinks": "url_to,links_to_target,refdomains_target",
  "site-explorer/organic-keywords": "keyword,best_position,volume,sum_traffic,best_position_url",
  "site-explorer/top-pages": "url,sum_traffic,keywords,top_keyword",
  "site-explorer/organic-competitors": "competitor_domain,keywords_common,traffic,domain_rating",
  "keywords-explorer/overview": "keyword,volume,difficulty,cpc,traffic_potential",
  "keywords-explorer/matching-terms": "keyword,volume,difficulty,traffic_potential",
  "keywords-explorer/related-terms": "keyword,volume,difficulty,traffic_potential",
  "keywords-explorer/search-suggestions": "keyword,volume,difficulty,traffic_potential",
  "serp-overview/serp-overview": "position,url,title,domain_rating,traffic",
};
const DEFAULT_ORDER = {
  "site-explorer/all-backlinks": "domain_rating_source:desc",
  "site-explorer/refdomains": "domain_rating:desc",
  "site-explorer/anchors": "refdomains:desc",
  "site-explorer/pages-by-backlinks": "links_to_target:desc",
  "site-explorer/organic-keywords": "sum_traffic:desc",
  "site-explorer/top-pages": "sum_traffic:desc",
  "keywords-explorer/matching-terms": "volume:desc",
  "keywords-explorer/related-terms": "volume:desc",
  "keywords-explorer/search-suggestions": "volume:desc",
};
// Short names kept from the original ahrefs-cli, so its commands still work.
const ALIASES = {
  "domain-rating": "site-explorer/domain-rating",
  "backlinks-stats": "site-explorer/backlinks-stats",
  metrics: "site-explorer/metrics",
  backlinks: "site-explorer/all-backlinks",
  "referring-domains": "site-explorer/refdomains",
  anchors: "site-explorer/anchors",
  "pages-by-backlinks": "site-explorer/pages-by-backlinks",
  "organic-keywords": "site-explorer/organic-keywords",
  "top-pages": "site-explorer/top-pages",
  "organic-competitors": "site-explorer/organic-competitors",
  "pages-by-traffic": "site-explorer/pages-by-traffic",
  "keyword-overview": "keywords-explorer/overview",
  "matching-terms": "keywords-explorer/matching-terms",
  "related-terms": "keywords-explorer/related-terms",
  "search-suggestions": "keywords-explorer/search-suggestions",
  "volume-history": "keywords-explorer/volume-history",
};

const byTool = {};
for (const e of SPEC.endpoints) (byTool[e.tool] ??= []).push(e);
const find = (tool, name) => byTool[tool]?.find((e) => e.name === name);
const key = (e) => `${e.tool}/${e.name}`;
const today = () => new Date().toISOString().slice(0, 10);
const flagName = (p) => (p === "select" ? "fields" : p.replace(/_/g, "-"));
const positionalOf = (e) => POSITIONAL.find((n) => e.params.some((p) => p.name === n && p.required));
const usage = (e) => {
  const pos = positionalOf(e);
  return `${BIN} ${e.tool} ${e.name}${pos ? ` <${pos}>` : ""}`;
};

function costLine(e) {
  const c = e.cost;
  if (!c) return undefined;
  if (c.kind === "per-row") {
    const v = Object.values(c.fields ?? {});
    return `per row: ${Math.min(...v)}-${Math.max(...v)} units per field, minimum ${c.minimum ?? 0} per request`;
  }
  return c.kind;
}

function estimateUnits(e, fields, rows) {
  const c = e.cost;
  if (!c) return undefined;
  if (c.kind === "free") return "0 (free)";
  if (c.kind !== "per-row" || !c.fields) return undefined;
  const perRow = fields.reduce((s, f) => s + (c.fields[f] ?? 1), 0);
  return `~${Math.max(c.minimum ?? 0, perRow * Math.max(rows, 1))} (estimate from Ahrefs' published unit costs)`;
}

// ---- argument parsing ----------------------------------------------------------------------------------------------

function parseArgs(e, args) {
  const flags = {};
  const positional = [];
  const valid = new Map(e.params.map((p) => [flagName(p.name), p]));
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith("--")) {
      positional.push(a);
      continue;
    }
    let [name, value] = a.slice(2).split(/=(.*)/s, 2);
    if (name in LOCAL_FLAGS) {
      flags[name] = true;
      continue;
    }
    const p = valid.get(name) ?? (name === "select" ? valid.get("fields") : undefined);
    if (!p) {
      throw new AxiError(`unknown flag --${name} for \`${e.tool} ${e.name}\``, "VALIDATION_ERROR", [
        `valid flags: ${[...valid.keys(), ...Object.keys(LOCAL_FLAGS)].map((f) => `--${f}`).join(", ")}`,
        `Run \`${BIN} ${e.tool} ${e.name} --help\` for types and defaults`,
      ]);
    }
    if (value === undefined) {
      if (p.type === "boolean" && (args[i + 1] === undefined || args[i + 1].startsWith("--"))) value = "true";
      else value = args[++i];
    }
    if (value === undefined) throw new AxiError(`--${name} needs a value`, "VALIDATION_ERROR", [`Run \`${BIN} ${e.tool} ${e.name} --help\``]);
    flags[p.name] = value;
  }
  const pos = positionalOf(e);
  if (positional.length > 1 || (positional.length === 1 && !pos)) {
    throw new AxiError(`unexpected argument${positional.length > 1 ? "s" : ""}: ${positional.join(" ")}`, "VALIDATION_ERROR", [
      `Usage: ${usage(e)} [--flag value]…`,
    ]);
  }
  if (positional.length === 1 && flags[pos] === undefined) flags[pos] = positional[0];
  return flags;
}

function buildParams(e, flags) {
  const params = {};
  for (const p of e.params) {
    let v = flags[p.name];
    if (v === undefined) {
      if (p.name === "select") v = DEFAULT_FIELDS[key(e)];
      else if (p.name === "order_by") v = DEFAULT_ORDER[key(e)];
      else if (p.name === "limit") v = DEFAULT_LIMIT;
      else if (p.name === "date" && p.required) v = today();
      else if (p.name === "country" && p.required) v = DEFAULT_COUNTRY;
    }
    if (v === undefined) {
      if (!p.required) continue;
      const hint =
        p.name === "select" && e.cost?.fields
          ? [`Pick fields, e.g. \`--fields ${Object.keys(e.cost.fields).slice(0, 4).join(",")}\``, `Run \`${BIN} ${e.tool} ${e.name} --help\` for every field`]
          : [`Usage: ${usage(e)} --${flagName(p.name)} <${p.type}>`];
      throw new AxiError(`--${flagName(p.name)} is required for \`${e.tool} ${e.name}\``, "VALIDATION_ERROR", hint);
    }
    if (p.enum && !p.enum.includes(isNaN(v) ? v : Number(v)) && !p.enum.includes(v)) {
      throw new AxiError(`--${flagName(p.name)} must be one of: ${p.enum.join(", ")}`, "VALIDATION_ERROR", [`got \`${v}\``]);
    }
    params[p.name] = coerce(p, v, e.method);
  }
  return params;
}

function coerce(p, v, method) {
  if (method === "GET") return String(v);
  if (p.type === "integer") return Number(v);
  if (p.type === "boolean") return v === true || v === "true";
  if (p.type === "array") return String(v).split(",").map((s) => s.trim()).filter(Boolean);
  if (p.type === "object") {
    try {
      return typeof v === "string" ? JSON.parse(v) : v;
    } catch {
      throw new AxiError(`--${flagName(p.name)} must be JSON`, "VALIDATION_ERROR", [`got \`${v}\``]);
    }
  }
  return String(v);
}

// ---- HTTP + cache --------------------------------------------------------------------------------------------------

function cacheDir(env) {
  return join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "ahrefs-axi");
}

async function call(e, params, { env, fetchImpl, noCache }) {
  const apiKey = env.AHREFS_API_KEY;
  if (!apiKey) {
    throw new AxiError("AHREFS_API_KEY is not set", "CONFIG_ERROR", [
      "Create an API key at https://app.ahrefs.com/account/api-keys and export AHREFS_API_KEY=<key>",
    ]);
  }
  const url = new URL(BASE + e.path);
  const init = { method: e.method, headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" } };
  if (e.method === "GET") for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  else {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(params);
  }
  const ck = createHash("sha256").update(`${e.method} ${url} ${init.body ?? ""}`).digest("hex");
  const file = join(cacheDir(env), `${ck}.json`);
  if (!noCache) {
    try {
      if (Date.now() - statSync(file).mtimeMs < CACHE_TTL_MS) {
        process.stderr.write("(cached)\n");
        return { data: JSON.parse(readFileSync(file, "utf8")), cached: true };
      }
    } catch {}
  }
  let res;
  try {
    res = await fetchImpl(url, init);
  } catch (err) {
    throw new AxiError(`could not reach the Ahrefs API: ${err.message}`, "NETWORK_ERROR", ["Check the connection and retry"]);
  }
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const msg = data.error || data.message || text.slice(0, 200) || `HTTP ${res.status}`;
    const help = [];
    if (res.status === 401) help.push("The API key was rejected: check AHREFS_API_KEY");
    if (res.status === 403) help.push(`This report needs the Ahrefs plan: ${e.plan ?? "unknown"} (with API access). Check your plan at https://app.ahrefs.com/account/billing`);
    if (res.status === 400) help.push(`Run \`${BIN} ${e.tool} ${e.name} --help\` for valid flags and fields`);
    throw new AxiError(`Ahrefs API ${res.status}: ${msg}`, `HTTP_${res.status}`, help);
  }
  if (!noCache) {
    try {
      mkdirSync(cacheDir(env), { recursive: true });
      writeFileSync(file, text);
    } catch {}
  }
  return { data, cached: false };
}

// ---- output shaping ------------------------------------------------------------------------------------------------

function truncate(value, full) {
  if (full) return value;
  if (typeof value === "string" && value.length > TRUNCATE) return `${value.slice(0, TRUNCATE)}… (truncated, ${value.length} chars total)`;
  if (Array.isArray(value)) return value.map((v) => truncate(v, full));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, truncate(v, full)]));
  return value;
}

function shape(e, params, data, flags, argv) {
  const full = !!flags.full;
  const listKey = Object.keys(data).find((k) => Array.isArray(data[k]));
  const fields = String(params.select ?? "").split(",").filter(Boolean);
  const out = {};
  const help = [];
  const subject = params.target ?? params.keyword ?? params.keywords ?? params.targets;
  if (listKey) {
    const rows = data[listKey];
    const limit = Number(params.limit);
    if (rows.length === 0) out[listKey] = `0 rows${subject ? ` for ${subject}` : ""}`;
    else {
      out.count = `${rows.length} rows${limit ? ` (limit ${limit}${rows.length >= limit ? "; more may exist" : ""})` : ""}`;
      out[listKey] = truncate(rows, full);
    }
    for (const [k, v] of Object.entries(data)) if (k !== listKey) out[k] = truncate(v, full);
    if (limit && rows.length >= limit) help.push(`Run \`${BIN} ${argv.join(" ")} --limit ${limit * 5}\` for more rows (more units)`);
    const units = estimateUnits(e, fields, rows.length);
    if (units) out.units = units;
  } else {
    Object.assign(out, truncate(data, full));
    const units = estimateUnits(e, fields, 1);
    if (units) out.units = units;
  }
  if (!full && JSON.stringify(out).includes("(truncated,")) help.push(`Add --full to see long text untruncated`);
  if (help.length) out.help = help;
  return out;
}

// ---- views ---------------------------------------------------------------------------------------------------------

function endpointHelp(e) {
  const pos = positionalOf(e);
  const flags = {};
  for (const p of e.params) {
    if (p.name === pos) continue;
    let def = p.default;
    if (p.name === "select") def = DEFAULT_FIELDS[key(e)] ?? def;
    if (p.name === "order_by") def = DEFAULT_ORDER[key(e)] ?? def;
    if (p.name === "limit") def = DEFAULT_LIMIT;
    if (p.name === "date" && p.required) def = "today";
    if (p.name === "country" && p.required) def = DEFAULT_COUNTRY;
    flags[`--${flagName(p.name)}`] = [p.type, p.required && def === undefined ? "required" : def !== undefined ? `default ${def}` : "", p.enum ? `one of ${p.enum.join("|")}` : "", p.desc]
      .filter(Boolean)
      .join("; ");
  }
  for (const [f, d] of Object.entries(LOCAL_FLAGS)) flags[`--${f}`] = d;
  const ex = pos ? `${usage(e).replace(`<${pos}>`, pos.startsWith("keyword") ? '"running shoes"' : "ahrefs.com")}` : usage(e);
  const out = {
    command: `${e.tool} ${e.name}`,
    description: e.description || e.summary,
    usage: `${usage(e)} [--flag value]…`,
    api: `${e.method} ${e.path}`,
    plan: e.plan,
    cost: costLine(e),
    flags,
  };
  if (e.cost?.fields) out.fields = Object.keys(e.cost.fields).join(",");
  out.examples = [ex, ...(e.params.some((p) => p.name === "limit") ? [`${ex} --limit 50`] : [])];
  return out;
}

function toolView(tool) {
  const eps = byTool[tool];
  return {
    tool,
    endpoints: eps.map((e) => ({ name: e.name, summary: e.summary, plan: e.plan ?? "", cost: e.cost?.kind ?? "" })),
    help: [`Run \`${BIN} ${tool} <endpoint> --help\` for flags, fields and unit cost`, `Run \`${usage(eps[0])}\` to try one`],
  };
}

async function home(ctx) {
  const out = { api_key: ctx.env.AHREFS_API_KEY ? "set (AHREFS_API_KEY)" : "missing: export AHREFS_API_KEY=<key>" };
  if (ctx.env.AHREFS_API_KEY) {
    try {
      const { data } = await call(find("subscription-info", "limits-and-usage"), {}, { ...ctx, noCache: true });
      out.account = data.limits_and_usage ?? data;
    } catch (err) {
      out.account = err.code === "HTTP_403" ? "this key's Ahrefs plan has no API v3 access (403 Insufficient plan); only public endpoints will work" : err.message;
    }
  }
  out.tools = Object.entries(byTool).map(([tool, eps]) => ({ tool, endpoints: eps.length }));
  out.aliases = Object.keys(ALIASES).join(", ");
  out.help = [
    `Run \`${BIN} <tool>\` to list a tool's endpoints, e.g. \`${BIN} site-explorer\``,
    `Run \`${BIN} referring-domains ahrefs.com\` or \`${BIN} keyword-overview "running shoes"\``,
    `Run \`${BIN} <tool> <endpoint> --help\` for flags, fields, plan and unit cost`,
  ];
  return out;
}

async function runEndpoint(e, args, ctx, argv) {
  if (args.includes("--help")) return endpointHelp(e);
  const flags = parseArgs(e, args);
  const params = buildParams(e, flags);
  const { data } = await call(e, params, { ...ctx, noCache: !!flags["no-cache"] });
  return shape(e, params, data, flags, argv);
}

const TOP_HELP = `usage: ${BIN} <tool> <endpoint> [<target|keyword>] [--flag value]…
       ${BIN} <alias> <target|keyword> [--flag value]…
       ${BIN}                      home: key status, account, tools
       ${BIN} <tool>               the tool's endpoints
       ${BIN} <tool> <endpoint> --help
read-only; every endpoint comes from Ahrefs' OpenAPI spec (${SPEC.endpoints.length} read endpoints, ${Object.keys(byTool).length} tools)
tools: ${Object.keys(byTool).join(", ")}
aliases: ${Object.keys(ALIASES).join(", ")}
global flags: --full (long text untruncated), --no-cache (skip the 24 h cache)
env: AHREFS_API_KEY (required), XDG_CACHE_HOME (cache location)
`;

export async function main({ argv = process.argv.slice(2), env = process.env, fetchImpl = globalThis.fetch, stdout } = {}) {
  const ctx = { env, fetchImpl };
  const commands = {};
  for (const tool of Object.keys(byTool)) {
    commands[tool] = async (args) => {
      const [name, ...rest] = args;
      if (!name || name === "--help") return toolView(tool);
      let e = find(tool, name);
      let restArgs = rest;
      if (!e && byTool[tool].length === 1) [e, restArgs] = [byTool[tool][0], args]; // e.g. serp-overview "<keyword>"
      if (!e) {
        throw new AxiError(`unknown endpoint \`${name}\` in ${tool}`, "VALIDATION_ERROR", [
          `endpoints: ${byTool[tool].map((x) => x.name).join(", ")}`,
        ]);
      }
      return runEndpoint(e, restArgs, ctx, [tool, e.name, ...restArgs.filter((a) => a !== "--help")]);
    };
  }
  for (const [alias, target] of Object.entries(ALIASES)) {
    const [tool, ...n] = target.split("/");
    const e = find(tool, n.join("/"));
    if (e) commands[alias] = (args) => runEndpoint(e, args, ctx, [alias, ...args]);
  }
  // Shadows axi-sdk-js's own update, which installs whatever npm has under this name; this CLI is not published there.
  commands.update = () => ({ update: "from the repository, not npm", steps: ["In your clone of martech-ai-skills-and-tools: `git pull`", `Then in CLI/${BIN}: \`npm install\``] });
  await runAxiCli({
    description: "Read-only Ahrefs API v3 for agents: backlinks, keywords, SERPs, rank tracking, site audit, GSC, web analytics",
    version: VERSION,
    argv,
    stdout,
    topLevelHelp: TOP_HELP,
    home: () => home(ctx),
    commands,
  });
}
