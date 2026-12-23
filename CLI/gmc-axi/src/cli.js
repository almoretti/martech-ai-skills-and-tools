// gmc-axi: an AXI for the Google Merchant API v1, generated from Google's discovery documents (src/methods.json),
// plus the report shortcuts of gmc-cli. Shape: gmc-axi <resource> <method> [ids…] [--flag value]…
// Reads run freely; every write needs --yes, and --dry-run prints the exact request instead of sending it.
import { readFileSync, writeFileSync, mkdirSync, chmodSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AxiError, runAxiCli } from "axi-sdk-js";
import { VERSION } from "./version.js";

const SPEC = JSON.parse(readFileSync(new URL("./methods.json", import.meta.url), "utf8"));
const BASE = "https://merchantapi.googleapis.com";
const SCOPE = "https://www.googleapis.com/auth/content";
const BIN = "gmc-axi";
const DEFAULT_LIMIT = 100;
const TRUNCATE = 500;
const RETRYABLE = new Set([429, 500, 502, 503, 504]);
const MANUAL_REDIRECT = "http://127.0.0.1:8765";
const CONFIG_PATH = (env) => join(env.GMC_CONFIG_DIR || join(homedir(), ".config", "gmc-cli"), "credentials.json"); // shared with gmc-cli
const LOCAL_FLAGS = {
  "merchant-id": "Merchant Center account ID (else GMC_SUBACCOUNT_ID, GMC_ACCOUNT_ID, the saved login)",
  fields: "Comma-separated fields (dot paths) to show per item",
  limit: `Most items to fetch across pages (default ${DEFAULT_LIMIT})`,
  full: "Whole items and untruncated text",
  body: "Request body: inline JSON, @file.json, or - for stdin",
  yes: "Send a write (required for every write)",
  "dry-run": "Print the exact request instead of sending it",
};
// Small default columns for the big objects; anything else shows its top-level scalars.
const DEFAULT_FIELDS = {
  products: "offerId,productAttributes.title,productAttributes.price.amountMicros,productAttributes.availability,feedLabel",
  "data-sources": "dataSourceId,displayName,input,primaryProductDataSource.feedLabel",
  promotions: "promotionId,contentLanguage,targetCountry,attributes.longTitle",
  issues: "title,severity,impactedDestinations",
};

const byResource = {};
for (const m of SPEC.methods) (byResource[m.resource] ??= []).push(m);
const kebab = (s) => s.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();

// ---- config and auth -----------------------------------------------------------------------------------------------

// A .env comes with whatever folder the command runs in, so only these names are read from it: account ids and paths
// to key files. GMC_CONFIG_DIR stays out, or a cloned repository could choose where `auth login` writes its token.
const DOTENV_NAMES = ["GMC_ACCOUNT_ID", "GMC_SUBACCOUNT_ID", "GMC_SERVICE_ACCOUNT_KEY", "GMC_OAUTH_TOKEN"];

// env plus the DOTENV_NAMES that ./.env sets and env does not (a variable set to an empty string counts as set).
function withDotenv(env, cwd) {
  const file = join(cwd, ".env");
  let text;
  try {
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return env;
    text = readFileSync(file, "utf8");
  } catch (err) {
    process.stderr.write(`(.env ignored: ${err.message})\n`);
    return env;
  }
  const out = { ...env };
  const taken = [];
  for (const line of text.split(/\r?\n/)) {
    const [name, value] = line.split(/=(.*)/s, 2).map((s) => s.trim());
    if (DOTENV_NAMES.includes(name) && value !== undefined && !(name in out)) {
      out[name] = value.replace(/^['"]+|['"]+$/g, "");
      taken.push(name);
    }
  }
  if (taken.length) process.stderr.write(`(from .env: ${taken.join(", ")})\n`); // names only: a value may be private
  return out;
}

const keyPath = (p) => p?.trim().replace(/^~(?=$|[/\\])/, () => homedir()); // quoted or .env values reach us with a literal ~

function savedConfig(env) {
  try {
    return JSON.parse(readFileSync(CONFIG_PATH(env), "utf8"));
  } catch {
    return {};
  }
}

function merchantId(env, flags) {
  const saved = savedConfig(env);
  const id = String(flags["merchant-id"] || env.GMC_SUBACCOUNT_ID || env.GMC_ACCOUNT_ID || saved.merchant_id || saved.account_id || "").trim();
  if (!id) {
    throw new AxiError("no merchant ID configured", "CONFIG_ERROR", [
      `Run \`${BIN} auth login --merchant-id <id>\`, set GMC_ACCOUNT_ID, or pass --merchant-id (the number at the top right of https://merchants.google.com)`,
    ]);
  }
  if (!/^\d+$/.test(id)) throw new AxiError(`merchant ID must be numeric, got \`${id}\``, "VALIDATION_ERROR");
  return id;
}

function authSource(env) {
  const key = keyPath(env.GMC_SERVICE_ACCOUNT_KEY);
  if (key) return { kind: "service-account", file: key };
  const token = keyPath(env.GMC_OAUTH_TOKEN);
  if (token) return { kind: "oauth-user", file: token };
  if (savedConfig(env).refresh_token) return { kind: "oauth-user", file: CONFIG_PATH(env) };
  return { kind: "adc" };
}

async function googleToken(env) {
  const { GoogleAuth, JWT, UserRefreshClient } = await import("google-auth-library");
  const src = authSource(env);
  try {
    if (src.kind === "service-account") {
      // Not GoogleAuth({ keyFile }): that also takes external_account files, which name their own token URL and a local
      // file to send there. JWT always asks Google's token endpoint.
      const k = JSON.parse(readFileSync(src.file, "utf8"));
      if (!k.client_email || !k.private_key) throw new Error("not a service-account key (no client_email or private_key)");
      return (await new JWT({ email: k.client_email, key: k.private_key, keyId: k.private_key_id, scopes: [SCOPE] }).getAccessToken()).token;
    }
    if (src.kind === "oauth-user") {
      const c = JSON.parse(readFileSync(src.file, "utf8"));
      const client = new UserRefreshClient(c.client_id, c.client_secret, c.refresh_token);
      return (await client.getAccessToken()).token;
    }
    const auth = new GoogleAuth({ scopes: [SCOPE] });
    return (await (await auth.getClient()).getAccessToken()).token;
  } catch (err) {
    throw new AxiError(`no usable Google credentials (${src.kind}${src.file ? `: ${src.file}` : ""}): ${err.message}`, "AUTH_ERROR", [
      `Run \`${BIN} auth login --client-id <id> --client-secret <secret> --merchant-id <id>\``,
      "or set GMC_SERVICE_ACCOUNT_KEY=<service-account.json>, or run `gcloud auth application-default login --scopes=https://www.googleapis.com/auth/content`",
    ]);
  }
}

// ---- HTTP ----------------------------------------------------------------------------------------------------------

async function request(ctx, method, path, { query, body } = {}) {
  const url = new URL(`${BASE}/${path.replace(/^\//, "")}`);
  for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) url.searchParams.set(k, v);
  const token = await ctx.getToken(ctx.env);
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await ctx.fetchImpl(url, {
        method,
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json", ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (err) {
      if (attempt < 4) {
        await ctx.sleep(Math.min(2 ** attempt, 30) * 1000);
        continue;
      }
      throw new AxiError(`could not reach the Merchant API: ${err.message}`, "NETWORK_ERROR", ["Check the connection and retry"]);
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
      data = { raw: text.slice(0, TRUNCATE) };
    }
    if (res.ok) return data;
    const msg = data.error?.message || text.slice(0, 300) || `HTTP ${res.status}`;
    const help = [];
    if (res.status === 401) help.push(`Credentials were rejected: run \`${BIN} auth login\` again`);
    if (/register|developer registration|GCP project/i.test(msg)) help.push(`Run \`${BIN} developer-registration register-gcp --yes\` once for this GCP project`);
    if (res.status === 403 && !help.length) help.push("The signed-in account has no access to this merchant ID, or the Merchant API is not enabled in the GCP project");
    if (res.status === 400 || res.status === 404) help.push(`Check the ids and flags: \`${BIN} <resource> <method> --help\``);
    throw new AxiError(`Merchant API ${res.status} on ${method} ${path}: ${msg}`, `HTTP_${res.status}`, help);
  }
}

// ---- arguments -----------------------------------------------------------------------------------------------------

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
      throw new AxiError(`unknown flag --${name} for \`${where}\``, "VALIDATION_ERROR", [
        `valid flags: ${Object.keys(valid).map((f) => `--${f}`).join(", ")}`,
        `Run \`${BIN} ${where} --help\``,
      ]);
    }
    if (valid[name] === "boolean") value = value ?? "true";
    else if (value === undefined) value = args[++i];
    if (value === undefined) throw new AxiError(`--${name} needs a value`, "VALIDATION_ERROR", [`Run \`${BIN} ${where} --help\``]);
    flags[name] = value;
  }
  return { flags, positional };
}

function readBody(raw) {
  try {
    if (raw === "-") return JSON.parse(readFileSync(0, "utf8"));
    if (raw.startsWith("@")) return JSON.parse(readFileSync(raw.slice(1), "utf8"));
    return JSON.parse(raw);
  } catch (err) {
    throw new AxiError(`--body is not valid JSON: ${err.message}`, "VALIDATION_ERROR", ["Pass inline JSON, @file.json, or - for stdin"]);
  }
}

// Fill a path parameter from its pattern: the account from the merchant ID, the other segments from positional ids.
function fillPath(param, positional, merchant) {
  if (positional.length === 1 && positional[0].includes("/")) return positional.shift(); // a full resource name
  const pattern = param.pattern.replace(/^\^|\$$/g, "");
  const slots = pattern.split("[^/]+").length - 1;
  const takesAccount = pattern.startsWith("accounts/[^/]+");
  const needed = takesAccount ? slots - 1 : slots;
  if (positional.length < needed) return null;
  const ids = positional.splice(0, needed);
  let i = 0;
  let first = true;
  return pattern.replace(/\[\^\/\]\+/g, () => {
    if (first && takesAccount) {
      first = false;
      return merchant;
    }
    first = false;
    return ids[i++];
  });
}

function idNames(param) {
  const parts = param.pattern.replace(/^\^|\$$/g, "").replace(/\[\^\/\]\+/g, "*").split("/");
  const names = [];
  for (let i = 1; i < parts.length; i++) if (parts[i] === "*" && !(i === 1 && parts[0] === "accounts")) names.push(`<${parts[i - 1].replace(/s$/, "")}>`);
  return names;
}

// ---- output --------------------------------------------------------------------------------------------------------

const get = (o, path) => path.split(".").reduce((v, k) => (v == null ? undefined : v[k]), o);

function truncate(value, full) {
  if (full) return value;
  if (typeof value === "string" && value.length > TRUNCATE) return `${value.slice(0, TRUNCATE)}… (truncated, ${value.length} chars total)`;
  if (Array.isArray(value)) return value.map((v) => truncate(v, full));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, truncate(v, full)]));
  return value;
}

function project(item, fields, full) {
  if (full) return item;
  if (fields) return Object.fromEntries(fields.map((f) => [f, get(item, f) ?? null]));
  const flat = Object.fromEntries(Object.entries(item).filter(([, v]) => v === null || typeof v !== "object"));
  return Object.keys(flat).length ? flat : item;
}

// ---- generated methods ---------------------------------------------------------------------------------------------

function methodHelp(m) {
  const pathParam = m.params.find((p) => p.location === "path");
  const ids = pathParam ? idNames(pathParam) : [];
  const flags = {};
  for (const p of m.params.filter((p) => p.location === "query" && !["pageToken", "pageSize"].includes(p.name))) {
    flags[`--${kebab(p.name)}`] = [p.type, p.required ? "required" : "", p.enum ? `one of ${p.enum.join("|")}` : "", p.desc].filter(Boolean).join("; ");
  }
  for (const f of ["merchant-id", ...(m.listKey ? ["limit", "fields"] : ["fields"]), "full", ...(m.body ? ["body"] : []), ...(m.write ? ["yes", "dry-run"] : [])]) flags[`--${f}`] = LOCAL_FLAGS[f];
  const call = `${BIN} ${m.resource} ${m.method}${ids.length ? ` ${ids.join(" ")}` : ""}`;
  return {
    command: `${m.resource} ${m.method}`,
    description: m.description,
    kind: m.write ? "WRITE: needs --yes; --dry-run shows the request" : "read",
    usage: `${call} [--flag value]…`,
    api: `${m.httpMethod} ${m.path}`,
    flags,
    examples: [m.write ? `${call}${m.body ? " --body @input.json" : ""} --dry-run` : call],
  };
}

async function runMethod(m, args, ctx) {
  if (args.includes("--help")) return methodHelp(m);
  const where = `${m.resource} ${m.method}`;
  const valid = { "merchant-id": "string", fields: "string", full: "boolean" };
  if (m.listKey) valid.limit = "string";
  if (m.body) valid.body = "string";
  if (m.write) Object.assign(valid, { yes: "boolean", "dry-run": "boolean" });
  const queryParams = m.params.filter((p) => p.location === "query" && !["pageToken"].includes(p.name));
  for (const p of queryParams) valid[kebab(p.name)] = p.type === "boolean" ? "boolean" : "string";
  const { flags, positional } = parseArgs(args, valid, where);

  const pathParam = m.params.find((p) => p.location === "path");
  const needsAccount = pathParam?.pattern.startsWith("^accounts/");
  const merchant = needsAccount ? merchantId(ctx.env, flags) : undefined;
  let path = m.path;
  if (pathParam) {
    const value = fillPath(pathParam, positional, merchant);
    if (!value) throw new AxiError(`\`${where}\` needs ${idNames(pathParam).join(" ")}`, "VALIDATION_ERROR", [`Usage: ${methodHelp(m).usage}`]);
    path = path.replace(`{+${pathParam.name}}`, value);
  }
  if (positional.length) throw new AxiError(`unexpected argument: ${positional.join(" ")}`, "VALIDATION_ERROR", [`Usage: ${methodHelp(m).usage}`]);
  const query = {};
  for (const p of queryParams) {
    const v = flags[kebab(p.name)];
    if (v === undefined) {
      if (p.required) throw new AxiError(`--${kebab(p.name)} is required for \`${where}\``, "VALIDATION_ERROR", [`Run \`${BIN} ${where} --help\``]);
      continue;
    }
    if (p.enum && !p.enum.includes(v)) throw new AxiError(`--${kebab(p.name)} must be one of: ${p.enum.join(", ")}`, "VALIDATION_ERROR", [`got \`${v}\``]);
    query[p.name] = v;
  }
  const body = m.body ? (flags.body ? readBody(flags.body) : m.httpMethod === "POST" ? {} : undefined) : undefined;

  if (m.write && (flags["dry-run"] || !flags.yes)) {
    const preview = { method: m.httpMethod, url: `${BASE}/${path}${Object.keys(query).length ? `?${new URLSearchParams(query)}` : ""}`, body: body ?? null };
    if (flags["dry-run"]) return { "dry-run": preview, help: [`Run the same command with --yes to send it`] };
    throw new AxiError(`\`${where}\` is a write: add --yes to send it`, "VALIDATION_ERROR", [`would send: ${preview.method} ${preview.url}`, `Add --dry-run to see the full request`]);
  }

  const fields = (flags.fields ?? (m.listKey ? DEFAULT_FIELDS[m.resource] : undefined))?.split(",").filter(Boolean);
  if (!m.listKey) {
    const data = await request(ctx, m.httpMethod, path, { query, body });
    if (m.write && !Object.keys(data).length) return { done: `${where} sent`, path };
    return truncate(fields ? project(data, fields, false) : data, !!flags.full);
  }
  const limit = Number(flags.limit ?? DEFAULT_LIMIT);
  if (!Number.isInteger(limit) || limit < 1) throw new AxiError("--limit must be a positive integer", "VALIDATION_ERROR");
  const items = [];
  let pageToken;
  do {
    const data = await request(ctx, m.httpMethod, path, { query: { ...query, pageSize: query.pageSize ?? Math.min(limit, 250), pageToken } });
    items.push(...(data[m.listKey] ?? []));
    pageToken = data.nextPageToken;
  } while (pageToken && items.length < limit);
  const shown = items.slice(0, limit);
  const more = !!pageToken || items.length > limit;
  if (!shown.length) return { [m.listKey]: `0 ${m.listKey}${merchant ? ` in account ${merchant}` : ""}` };
  const out = {
    count: `${shown.length}${more ? ` (more available; raise --limit)` : " (all)"}`,
    [m.listKey]: truncate(shown.map((i) => project(i, fields, !!flags.full)), !!flags.full),
  };
  const help = [];
  if (more) help.push(`Run \`${BIN} ${m.resource} ${m.method} --limit ${limit * 5}\` for more`);
  if (!flags.full) help.push(`Add --fields a,b.c to pick columns, or --full for whole items`);
  out.help = help;
  return out;
}

function resourceView(resource) {
  return {
    resource,
    methods: byResource[resource].map((m) => ({ method: m.method, kind: m.write ? "write" : "read", description: m.description.slice(0, 100) })),
    help: [`Run \`${BIN} ${resource} <method> --help\` for ids, flags and an example`],
  };
}

// ---- report shortcuts (queries verified against the live API in gmc-cli) -------------------------------------------

const daysAgo = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
const check = (name, v, re, hint) => {
  if (!re.test(String(v))) throw new AxiError(`--${name} must be ${hint}, got \`${v}\``, "VALIDATION_ERROR");
  return v;
};
const DATE = [/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD"];
const SHORTCUTS = {
  performance: {
    description: "Clicks, impressions, CTR and conversions by product for a date range",
    flags: { start: `YYYY-MM-DD (default ${30} days ago)`, end: "YYYY-MM-DD (default today)", "order-by": "clicks|impressions|click_through_rate|conversions|conversion_value (default clicks)", top: "rows (default 100)" },
    query: (f) =>
      `SELECT offer_id, title, clicks, impressions, click_through_rate, conversions, conversion_value FROM product_performance_view WHERE date BETWEEN '${check("start", f.start ?? daysAgo(30), ...DATE)}' AND '${check("end", f.end ?? daysAgo(0), ...DATE)}' ORDER BY ${check("order-by", f["order-by"] ?? "clicks", /^(clicks|impressions|click_through_rate|conversions|conversion_value)$/, "a metric name")} DESC LIMIT ${check("top", f.top ?? 100, /^\d+$/, "a number")}`,
  },
  "zero-clicks": {
    description: "Products with impressions but no clicks",
    flags: { "min-impressions": "default 100", start: "YYYY-MM-DD (default 30 days ago)", end: "YYYY-MM-DD (default today)" },
    query: (f) =>
      `SELECT offer_id, title, impressions, clicks, click_through_rate FROM product_performance_view WHERE date BETWEEN '${check("start", f.start ?? daysAgo(30), ...DATE)}' AND '${check("end", f.end ?? daysAgo(0), ...DATE)}' AND impressions >= ${check("min-impressions", f["min-impressions"] ?? 100, /^\d+$/, "a number")} AND clicks = 0 ORDER BY impressions DESC LIMIT 200`,
  },
  "price-competitiveness": {
    description: "Your prices against the benchmark price",
    flags: { top: "rows (default 100)" },
    query: (f) => `SELECT report_country_code, id, offer_id, title, price, benchmark_price FROM price_competitiveness_product_view LIMIT ${check("top", f.top ?? 100, /^\d+$/, "a number")}`,
  },
  "price-insights": {
    description: "Google's suggested prices and their predicted effect",
    flags: { top: "rows (default 100)" },
    query: (f) =>
      `SELECT id, offer_id, title, suggested_price, predicted_impressions_change_fraction, predicted_clicks_change_fraction, predicted_conversions_change_fraction FROM price_insights_product_view LIMIT ${check("top", f.top ?? 100, /^\d+$/, "a number")}`,
  },
  "best-sellers": {
    description: "Best-selling product clusters in a country",
    flags: { country: "ISO country code (default GB)", granularity: "WEEKLY|MONTHLY (default WEEKLY)", top: "rows (default 100)" },
    query: (f) =>
      `SELECT report_date, report_granularity, report_country_code, report_category_id, title, brand, rank, previous_rank, relative_demand FROM best_sellers_product_cluster_view WHERE report_country_code = '${check("country", f.country ?? "GB", /^[A-Z]{2}$/, "a two-letter country code")}' AND report_granularity = '${check("granularity", f.granularity ?? "WEEKLY", /^(WEEKLY|MONTHLY)$/, "WEEKLY or MONTHLY")}' ORDER BY rank LIMIT ${check("top", f.top ?? 100, /^\d+$/, "a number")}`,
  },
  demoted: {
    description: "Eligible but limited products, with their issues",
    flags: { top: "rows (default 200)" },
    query: (f) => `SELECT id, offer_id, title, item_issues FROM product_view WHERE aggregated_reporting_context_status = 'ELIGIBLE_LIMITED' LIMIT ${check("top", f.top ?? 200, /^\d+$/, "a number")}`,
  },
  disapproved: {
    description: "Disapproved or not-eligible products, with their issues",
    flags: { top: "rows (default 500)" },
    query: (f) =>
      `SELECT id, offer_id, title, aggregated_reporting_context_status, item_issues FROM product_view WHERE aggregated_reporting_context_status = 'NOT_ELIGIBLE_OR_DISAPPROVED' LIMIT ${check("top", f.top ?? 500, /^\d+$/, "a number")}`,
  },
  competitors: {
    description: "Merchants that outrank you on Shopping in a category",
    flags: { country: "default GB", category: "Google product category ID (default 469, Health & Beauty)", "traffic-source": "ALL|ADS|ORGANIC (default ALL)", start: "YYYY-MM-DD (default 30 days ago)", end: "YYYY-MM-DD (default today)", top: "rows (default 50)" },
    query: (f) =>
      `SELECT report_country_code, report_category_id, traffic_source, domain, rank, ads_organic_ratio, page_overlap_rate, higher_position_rate FROM competitive_visibility_top_merchant_view WHERE report_country_code = '${check("country", f.country ?? "GB", /^[A-Z]{2}$/, "a two-letter country code")}' AND traffic_source = '${check("traffic-source", f["traffic-source"] ?? "ALL", /^(ALL|ADS|ORGANIC)$/, "ALL, ADS or ORGANIC")}' AND report_category_id = ${check("category", f.category ?? 469, /^\d+$/, "a number")} AND date BETWEEN '${check("start", f.start ?? daysAgo(30), ...DATE)}' AND '${check("end", f.end ?? daysAgo(0), ...DATE)}' ORDER BY rank LIMIT ${check("top", f.top ?? 50, /^\d+$/, "a number")}`,
  },
  "issues-summary": {
    description: "Every not-eligible product's issues, counted by status, severity, code and attribute",
    flags: { "max-pages": "pages of results to scan (default 20)" },
    query: () => "SELECT id, offer_id, title, aggregated_reporting_context_status, item_issues FROM product_view WHERE aggregated_reporting_context_status != 'ELIGIBLE'",
  },
};

async function reportRows(ctx, merchant, query, maxPages) {
  const rows = [];
  let pageToken;
  for (let i = 0; i < maxPages; i++) {
    const data = await request(ctx, "POST", `reports/v1/accounts/${merchant}/reports:search`, { body: pageToken ? { query, pageToken } : { query } });
    rows.push(...(data.results ?? []).map((r) => (Object.keys(r).length === 1 ? Object.values(r)[0] : r))); // unwrap {productPerformanceView: {...}}
    pageToken = data.nextPageToken;
    if (!pageToken) break;
  }
  return { rows, more: !!pageToken };
}

function summarizeIssues(rows) {
  const tally = () => ({});
  const status = tally(), severity = tally(), codes = tally(), attrs = tally();
  const inc = (t, k) => (t[k] = (t[k] ?? 0) + 1);
  for (const pv of rows) {
    inc(status, pv.aggregatedReportingContextStatus ?? "UNKNOWN");
    for (const issue of pv.itemIssues ?? []) {
      inc(codes, issue.type?.code ?? "unknown");
      if (issue.type?.canonicalAttribute) inc(attrs, issue.type.canonicalAttribute);
      inc(severity, issue.severity?.aggregatedSeverity ?? "UNKNOWN");
    }
  }
  const top = (t, n) => Object.entries(t).sort((a, b) => b[1] - a[1]).slice(0, n).map(([key, count]) => ({ key, count }));
  return { scanned: rows.length, status: top(status, 10), severity: top(severity, 10), top_issue_codes: top(codes, 30), top_attributes: top(attrs, 30) };
}

async function reportCommand(args, ctx) {
  const [name, ...rest] = args;
  if (!name || name === "--help") {
    return {
      command: "report",
      shortcuts: Object.entries(SHORTCUTS).map(([k, s]) => ({ name: k, description: s.description })),
      help: [`Run \`${BIN} report performance\`, or \`${BIN} report query "<Merchant Reports query>"\``, `Run \`${BIN} report <name> --help\` for its flags`],
    };
  }
  if (name === "query") {
    if (rest.includes("--help")) return { command: "report query", usage: `${BIN} report query "<query>" [--max-pages 20] [--merchant-id <id>] [--full]`, examples: [`${BIN} report query "SELECT offer_id, clicks FROM product_performance_view WHERE date DURING LAST_7_DAYS"`] };
    const { flags, positional } = parseArgs(rest, { "merchant-id": "string", "max-pages": "string", full: "boolean" }, "report query");
    if (positional.length !== 1) throw new AxiError("pass the query as one quoted argument", "VALIDATION_ERROR", [`${BIN} report query "SELECT offer_id, clicks FROM product_performance_view WHERE date DURING LAST_7_DAYS"`]);
    return reportOutput(ctx, flags, positional[0], "query");
  }
  const s = SHORTCUTS[name];
  if (!s) throw new AxiError(`unknown report \`${name}\``, "VALIDATION_ERROR", [`reports: query, ${Object.keys(SHORTCUTS).join(", ")}`]);
  const valid = Object.fromEntries([...Object.keys(s.flags), "merchant-id", "full", "max-pages"].map((f) => [f, f === "full" ? "boolean" : "string"]));
  if (rest.includes("--help")) return { command: `report ${name}`, description: s.description, flags: { ...Object.fromEntries(Object.entries(s.flags).map(([k, v]) => [`--${k}`, v])), "--merchant-id": LOCAL_FLAGS["merchant-id"], "--full": LOCAL_FLAGS.full }, examples: [`${BIN} report ${name}`] };
  const { flags, positional } = parseArgs(rest, valid, `report ${name}`);
  if (positional.length) throw new AxiError(`unexpected argument: ${positional.join(" ")}`, "VALIDATION_ERROR", [`Run \`${BIN} report ${name} --help\``]);
  return reportOutput(ctx, flags, s.query(flags), name);
}

async function reportOutput(ctx, flags, query, name) {
  const merchant = merchantId(ctx.env, flags);
  const maxPages = Number(check("max-pages", flags["max-pages"] ?? 20, /^\d+$/, "a number"));
  const { rows, more } = await reportRows(ctx, merchant, query, maxPages);
  if (name === "issues-summary") return { ...summarizeIssues(rows), query };
  if (!rows.length) return { results: `0 rows in account ${merchant}`, query };
  const out = { count: more ? `${rows.length} (stopped at --max-pages ${maxPages}; more exist)` : rows.length, results: truncate(rows, !!flags.full), query };
  if (more) out.help = [`Raise --max-pages to scan further`];
  return out;
}

// ---- auth commands -------------------------------------------------------------------------------------------------

async function authCommand(args, ctx) {
  const [sub, ...rest] = args;
  if (sub === "login") {
    if (rest.includes("--help")) return { command: "auth login", description: "Browser OAuth (Desktop-app client) saved to ~/.config/gmc-cli/credentials.json, shared with gmc-cli", usage: `${BIN} auth login --client-id <id> --client-secret <secret> [--merchant-id <id>] [--manual | --code <url>]`, flags: { "--manual": "no browser on this machine: print a sign-in link to open on any device (step 1 of 2)", "--code": "step 2: the URL the browser landed on after --manual (or just its code)" } };
    const { flags } = parseArgs(rest, { "client-id": "string", "client-secret": "string", "merchant-id": "string", manual: "boolean", code: "string" }, "auth login");
    return login(ctx.env, flags);
  }
  if (sub === "status" || !sub) return authStatus(ctx);
  throw new AxiError(`unknown auth command \`${sub}\``, "VALIDATION_ERROR", [`Run \`${BIN} auth status\` or \`${BIN} auth login --help\``]);
}

async function authStatus(ctx) {
  const src = authSource(ctx.env);
  const out = { auth: `${src.kind}${src.file ? ` (${src.file})` : ""}` };
  let merchant;
  try {
    merchant = merchantId(ctx.env, {});
    out.merchant_id = merchant;
  } catch (err) {
    out.merchant_id = `not set: ${err.suggestions[0] ?? err.message}`;
  }
  if (merchant) {
    try {
      const acct = await request(ctx, "GET", `accounts/v1/accounts/${merchant}`);
      out.account = { name: acct.accountName, timeZone: acct.timeZone?.id, adultContent: acct.adultContent };
    } catch (err) {
      out.account = err.message;
      if (err.suggestions?.length) out.fix = err.suggestions;
    }
  }
  return out;
}

async function login(env, flags) {
  const saved = savedConfig(env);
  const clientId = flags["client-id"] || saved.client_id;
  const clientSecret = flags["client-secret"] || saved.client_secret;
  if (!clientId || !clientSecret) {
    throw new AxiError("--client-id and --client-secret are required (none saved yet)", "VALIDATION_ERROR", [
      "Create them: Google Cloud Console → APIs & Services → Credentials → OAuth client ID → Desktop app; enable the Merchant API in the same project",
    ]);
  }
  const { OAuth2Client } = await import("google-auth-library");
  // Two-step sign-in for a machine without a browser: --manual prints the link; after signing in on any device the
  // browser fails to load 127.0.0.1 (expected) and --code takes the URL from its address bar.
  if (flags.manual || flags.code) {
    const pasted = String(flags.code ?? "");
    const isUrl = /^https?:/.test(pasted);
    const client = new OAuth2Client(clientId, clientSecret, isUrl ? new URL(pasted).origin : MANUAL_REDIRECT);
    if (flags.manual) {
      return {
        step: "1 of 2: open this link on any device and sign in",
        url: client.generateAuthUrl({ access_type: "offline", prompt: "consent", scope: [SCOPE] }),
        help: [`The browser then fails to open 127.0.0.1: that is expected. Copy the URL from its address bar and run \`${BIN} auth login --code "<that url>"\``],
      };
    }
    const code = isUrl ? new URL(pasted).searchParams.get("code") : pasted;
    if (!code) throw new AxiError("no authorization code in --code", "VALIDATION_ERROR", ["Paste the whole URL from the address bar after signing in"]);
    return saveLogin(env, flags, saved, clientId, clientSecret, (await client.getToken(code)).tokens);
  }
  const http = await import("node:http");
  const { exec } = await import("node:child_process");
  const server = http.createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const redirect = `http://127.0.0.1:${server.address().port}`;
  const client = new OAuth2Client(clientId, clientSecret, redirect);
  const url = client.generateAuthUrl({ access_type: "offline", prompt: "consent", scope: [SCOPE] });
  process.stderr.write(`Opening the browser to sign in. If it does not open, visit:\n${url}\n`);
  const opener = process.platform === "win32" ? `start "" "${url}"` : process.platform === "darwin" ? `open "${url}"` : `xdg-open "${url}"`;
  exec(opener, () => {});
  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new AxiError("timed out waiting for the browser sign-in (5 min)", "AUTH_ERROR", ["Run the login again"])), 300000);
    server.on("request", (req, res) => {
      const q = new URL(req.url, redirect).searchParams;
      res.end(q.get("code") ? "Signed in. You can close this tab." : "Sign-in failed. You can close this tab.");
      clearTimeout(timer);
      q.get("code") ? resolve(q.get("code")) : reject(new AxiError(`sign-in failed: ${q.get("error") ?? "no code"}`, "AUTH_ERROR"));
    });
  }).finally(() => server.close());
  return saveLogin(env, flags, saved, clientId, clientSecret, (await client.getToken(code)).tokens);
}

function saveLogin(env, flags, saved, clientId, clientSecret, tokens) {
  if (!tokens.refresh_token) throw new AxiError("Google returned no refresh token", "AUTH_ERROR", ["Remove the app's access at https://myaccount.google.com/permissions and log in again"]);
  const data = { type: "authorized_user", client_id: clientId, client_secret: clientSecret, refresh_token: tokens.refresh_token, token_uri: "https://oauth2.googleapis.com/token", scopes: [SCOPE] };
  const merchant = flags["merchant-id"] || saved.merchant_id || saved.account_id;
  if (merchant) data.merchant_id = String(merchant);
  const file = CONFIG_PATH(env);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, JSON.stringify(data, null, 2));
  try {
    chmodSync(file, 0o600);
  } catch {}
  return { login: "saved", file, merchant_id: data.merchant_id ?? "not set: pass --merchant-id or set GMC_ACCOUNT_ID", help: [`Run \`${BIN}\` to check access`] };
}

// ---- raw -----------------------------------------------------------------------------------------------------------

async function rawCommand(args, ctx) {
  if (args.includes("--help") || !args.length) return { command: "raw", usage: `${BIN} raw <GET|POST|PATCH|PUT|DELETE> <path> [--param k=v]… [--body json|@file|-] [--yes] [--dry-run]`, examples: [`${BIN} raw GET accounts/v1/accounts/<id>/issues`] };
  const [method, path, ...rest] = args;
  const M = String(method).toUpperCase();
  if (!["GET", "POST", "PATCH", "PUT", "DELETE"].includes(M) || !path) throw new AxiError("usage: raw <METHOD> <path>", "VALIDATION_ERROR", [`${BIN} raw GET accounts/v1/accounts/<id>/issues`]);
  const query = {};
  const params = [];
  for (let i = 0; i < rest.length; i++) if (rest[i] === "--param") params.push(rest[++i]);
  const { flags } = parseArgs(rest.filter((a, i) => a !== "--param" && rest[i - 1] !== "--param"), { body: "string", yes: "boolean", "dry-run": "boolean", full: "boolean" }, "raw");
  for (const kv of params) {
    const [k, v] = String(kv).split(/=(.*)/s, 2);
    query[k] = v;
  }
  const body = flags.body ? readBody(flags.body) : undefined;
  if (M !== "GET" && (flags["dry-run"] || !flags.yes)) {
    const preview = { method: M, url: `${BASE}/${path}`, query, body: body ?? null };
    if (flags["dry-run"]) return { "dry-run": preview };
    throw new AxiError(`raw ${M} may write: add --yes to send it`, "VALIDATION_ERROR", ["Add --dry-run to see the request"]);
  }
  return truncate(await request(ctx, M, path, { query, body }), !!flags.full);
}

// ---- home and main -------------------------------------------------------------------------------------------------

async function home(ctx) {
  const out = await authStatus(ctx);
  out.resources = Object.entries(byResource).map(([resource, ms]) => ({ resource, read: ms.filter((m) => !m.write).length, write: ms.filter((m) => m.write).length }));
  out.help = [
    `Run \`${BIN} products list\` or \`${BIN} report issues-summary\``,
    `Run \`${BIN} <resource>\` for its methods, \`${BIN} report\` for report shortcuts`,
    `Run \`${BIN} auth login --help\` to sign in`,
  ];
  return out;
}

const TOP_HELP = `usage: ${BIN} <resource> <method> [ids…] [--flag value]…
       ${BIN}                         home: auth, account, resources
       ${BIN} <resource>              its methods (read / write)
       ${BIN} report <shortcut>|query "<query>"
       ${BIN} auth login|status
       ${BIN} raw <METHOD> <path>
Merchant API v1, every method from Google's discovery documents (${SPEC.methods.length} methods, ${Object.keys(byResource).length} resources).
Writes need --yes; --dry-run prints the exact request. The account in every path comes from --merchant-id, GMC_SUBACCOUNT_ID,
GMC_ACCOUNT_ID or the saved login. A .env in the working directory may set GMC_ACCOUNT_ID, GMC_SUBACCOUNT_ID,
GMC_SERVICE_ACCOUNT_KEY and GMC_OAUTH_TOKEN; variables already set win.
auth (first match): GMC_SERVICE_ACCOUNT_KEY, GMC_OAUTH_TOKEN, ~/.config/gmc-cli/credentials.json (auth login), Application Default Credentials
`;

export async function main({ argv = process.argv.slice(2), env = process.env, fetchImpl = globalThis.fetch, getToken = googleToken, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), stdout, cwd = "." } = {}) {
  const ctx = { env: withDotenv(env, cwd), fetchImpl, getToken, sleep };
  const commands = { report: (a) => reportCommand(a, ctx), auth: (a) => authCommand(a, ctx), raw: (a) => rawCommand(a, ctx) };
  for (const [resource, ms] of Object.entries(byResource)) {
    commands[resource] = async (args) => {
      const [name, ...rest] = args;
      if (!name || name === "--help") return resourceView(resource);
      const m = ms.find((x) => x.method === name);
      if (!m) throw new AxiError(`unknown method \`${name}\` for ${resource}`, "VALIDATION_ERROR", [`methods: ${ms.map((x) => x.method).join(", ")}`]);
      return runMethod(m, rest, ctx);
    };
  }
  // Shadows axi-sdk-js's own update, which installs whatever npm has under this name; this CLI is not published there.
  commands.update = () => ({ update: "from the repository, not npm", steps: ["In your clone of martech-ai-skills-and-tools: `git pull`", `Then in CLI/${BIN}: \`npm install\``] });
  await runAxiCli({
    description: "Google Merchant Center (Merchant API v1) for agents: products, issues, feeds, reports, promotions, account settings",
    version: VERSION,
    argv,
    stdout,
    topLevelHelp: TOP_HELP,
    home: () => home(ctx),
    commands,
  });
}
