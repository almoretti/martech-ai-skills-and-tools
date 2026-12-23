// google-ads-axi: a read-only AXI for the Google Ads API. Curated GAQL reports (src/reports.js), raw GAQL (`query`),
// field metadata (`fields`), accounts and auth. Shape: google-ads-axi <command> <customer-id> [<id>…] [--flag value]…
import { AxiError, runAxiCli } from "axi-sdk-js";
import { describeAuth, loadCredentials, login, MISSING_HELP, credentialsPath } from "./auth.js";
import { jsonOptions, rowsDoc, wantsJson } from "./json.js";
import { ALIASES, METRIC_ORDER, REPORTS } from "./reports.js";
import { VERSION } from "./version.js";

export const API_VERSION = "v26"; // GOOGLE_ADS_API_VERSION overrides
const BIN = "google-ads-axi";
const DEFAULT_LIMIT = 50;
const QUERY_LIMIT = 100;
const TRUNCATE = 500;
const DURING = ["TODAY", "YESTERDAY", "LAST_7_DAYS", "LAST_14_DAYS", "LAST_30_DAYS", "LAST_BUSINESS_WEEK", "THIS_MONTH", "LAST_MONTH",
  "THIS_WEEK_SUN_TODAY", "THIS_WEEK_MON_TODAY", "LAST_WEEK_SUN_SAT", "LAST_WEEK_MON_SUN"];
// Money fields that Google returns in micros without a _micros suffix.
const MICRO_METRICS = new Set(["average_cpc", "average_cpm", "average_cpe", "average_cpv", "average_cost", "cost_per_conversion",
  "cost_per_all_conversions", "active_view_cpm", "cost_per_current_model_attributed_conversion"]);
const MONEY_NOTE = "money columns are in the account currency: Google returns micros, divided by 1,000,000 here (cost_micros -> cost)";

const COMMON_FLAGS = {
  limit: "max rows (default 50)",
  fields: "GAQL fields to select, comma-separated; replaces the defaults, or `+a,b` appends",
  where: "extra GAQL condition, ANDed, e.g. \"campaign.name LIKE '%brand%'\"",
  "order-by": "GAQL ORDER BY, e.g. \"metrics.clicks DESC\"",
  full: "show long text untruncated",
  json: "print JSON instead of TOON: `rows` (always an array), `count`, `more` (true when more rows exist), `total`",
  "dry-run": "print the GAQL request without sending it (no credentials needed)",
  credentials: "credentials JSON file (default ~/.config/google-ads-cli/credentials.json)",
};
const BOOL = new Set(["full", "json", "dry-run", "details", "no-browser", "manual"]);

const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = (n, from = new Date()) => new Date(from.getTime() - n * 864e5).toISOString().slice(0, 10);
const listOf = (s) => String(s).split(",").map((x) => x.trim()).filter(Boolean);
const usageErr = (msg, help = []) => new AxiError(msg, "VALIDATION_ERROR", help);

// ---- argument parsing ----------------------------------------------------------------------------------------------

function parseArgs(command, args, valid) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith("--")) {
      positional.push(a);
      continue;
    }
    let [name, value] = a.slice(2).split(/=(.*)/s, 2);
    if (!(name in valid)) {
      throw usageErr(`unknown flag --${name} for \`${command}\``, [
        `valid flags: ${Object.keys(valid).map((f) => `--${f}`).join(", ")}`,
        `Run \`${BIN} ${command} --help\` for defaults and examples`,
      ]);
    }
    if (BOOL.has(name)) value = value === undefined ? true : value !== "false";
    else if (value === undefined) value = args[++i];
    if (value === undefined) throw usageErr(`--${name} needs a value`, [`Run \`${BIN} ${command} --help\``]);
    flags[name] = value;
  }
  return { flags, positional };
}

function customerId(raw) {
  const id = String(raw).replace(/^customers\//, "").replace(/-/g, "");
  if (!/^\d{10}$/.test(id)) throw usageErr(`customer id must be 10 digits, got \`${raw}\``, [`Run \`${BIN} customers\` to list the accounts you can read`]);
  return id;
}

function numericId(name, v) {
  if (!/^\d+$/.test(String(v))) throw usageErr(`${name} must be a numeric id, got \`${v}\``);
  return String(v);
}

function dateFlag(name, v) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || isNaN(Date.parse(v))) throw usageErr(`--${name} must be YYYY-MM-DD, got \`${v}\``);
  return v;
}

// positional = [customer-id, ...detail ids]; the customer id may come from GOOGLE_ADS_CUSTOMER_ID instead.
function splitPositional(command, positional, names, env) {
  const usage = `${BIN} ${command} <customer-id>${names.map((n) => ` <${n}>`).join("")}`;
  let all = positional;
  if (positional.length === names.length && env.GOOGLE_ADS_CUSTOMER_ID) all = [env.GOOGLE_ADS_CUSTOMER_ID, ...positional];
  if (all.length !== names.length + 1) {
    throw usageErr(all.length < names.length + 1 ? `missing ${all.length === 0 ? "<customer-id>" : `<${names[all.length - 1]}>`}` : `unexpected argument: ${all.slice(names.length + 1).join(" ")}`, [
      `Usage: ${usage}`,
      ...(all.length === 0 ? [`Run \`${BIN} customers\` to list account ids (or set GOOGLE_ADS_CUSTOMER_ID)`] : []),
    ]);
  }
  return { cid: customerId(all[0]), ids: all.slice(1) };
}

// ---- GAQL ----------------------------------------------------------------------------------------------------------

function reportFlags(def) {
  const f = { ...COMMON_FLAGS };
  for (const k of Object.keys(def.filters ?? {})) f[k] = `${k} id`;
  for (const [k, [, values]] of Object.entries(def.enums ?? {})) f[k] = `one of ${values.join("|")}`;
  if (def.status) f.status = "ENABLED|PAUSED|REMOVED|… or ALL (default: everything except REMOVED)";
  if (def.metrics) {
    Object.assign(f, {
      during: `predefined range (default LAST_30_DAYS): ${DURING.join("|")}`,
      start: "start date YYYY-MM-DD (with --end; overrides --during)",
      end: "end date YYYY-MM-DD (default today when --start is set)",
      segments: "split rows by segments, e.g. date,device,ad_network_type,day_of_week",
    });
  }
  if (def.range) Object.assign(f, { start: `start date YYYY-MM-DD (default 14 days ago; Google keeps ${def.range.maxDays} days)`, end: "end date YYYY-MM-DD (default today)" });
  if (def.single) delete f.limit;
  return f;
}

function buildQuery(def, flags, ids) {
  let fields = def.fields;
  if (flags.fields) fields = String(flags.fields).startsWith("+") ? [...def.fields, ...listOf(flags.fields.slice(1))] : listOf(flags.fields);
  if (flags.segments) fields = [...fields, ...listOf(flags.segments).map((s) => (s.startsWith("segments.") ? s : `segments.${s}`))];
  fields = [...new Set(fields)];
  for (const f of fields) if (!/^[a-z0-9_.]+$/.test(f)) throw usageErr(`invalid field name \`${f}\``, [`Run \`${BIN} fields ${def.from}\` for valid names`]);

  const where = [...(def.where ?? [])];
  const notes = [];
  (def.detail ?? []).forEach(([name, field], i) => where.push(`${field} = ${numericId(`<${name}>`, ids[i])}`));
  for (const [flag, field] of Object.entries(def.filters ?? {})) {
    if (flags[flag] === undefined) continue;
    where.push(`${field} = ${numericId(`--${flag}`, flags[flag])}`);
    // Filtering on a segmenting resource (campaign in geographic_view, …) needs the field selected too.
    if (!fields.includes(field)) fields.push(field);
  }
  for (const [flag, [field, values]] of Object.entries(def.enums ?? {})) {
    if (flags[flag] === undefined) continue;
    const v = String(flags[flag]).toUpperCase();
    if (!values.includes(v)) throw usageErr(`--${flag} must be one of: ${values.join(", ")}`, [`got \`${flags[flag]}\``]);
    where.push(`${field} = '${v}'`);
  }
  if (def.status && !def.detail) {
    const s = String(flags.status ?? "").toUpperCase();
    if (s && !/^[A-Z_]+$/.test(s)) throw usageErr(`--status must be an enum value like ENABLED, PAUSED, REMOVED or ALL, got \`${flags.status}\``);
    if (!s) where.push(`${def.status} != 'REMOVED'`), notes.push("status != REMOVED");
    else if (s !== "ALL") where.push(`${def.status} = '${s}'`), notes.push(`status = ${s}`);
  }
  let period;
  if (def.metrics) {
    if (flags.end && !flags.start) throw usageErr("--end needs --start", ["Or use --during LAST_30_DAYS"]);
    if (flags.start) {
      const [a, b] = [dateFlag("start", flags.start), flags.end ? dateFlag("end", flags.end) : today()];
      where.push(`segments.date BETWEEN '${a}' AND '${b}'`);
      period = `${a} to ${b}`;
    } else {
      const d = String(flags.during ?? "LAST_30_DAYS").toUpperCase();
      if (!DURING.includes(d)) throw usageErr(`--during must be one of: ${DURING.join(", ")}`, ["Or pass --start YYYY-MM-DD --end YYYY-MM-DD"]);
      where.push(`segments.date DURING ${d}`);
      period = d;
    }
  }
  if (def.range) {
    const b = flags.end ? dateFlag("end", flags.end) : today();
    const a = flags.start ? dateFlag("start", flags.start) : daysAgo(14, new Date(b));
    // Google's own samples use date strings; the day after --end makes the end date inclusive.
    where.push(`${def.range.field} >= '${a}'`, `${def.range.field} <= '${daysAgo(-1, new Date(b))}'`);
    period = `${a} to ${b}`;
  }
  if (flags.where) where.push(`(${flags.where})`);

  let order = flags["order-by"] ?? def.order ?? (def.metrics ? METRIC_ORDER : undefined);
  // GAQL cannot order by a field that is not selected; drop a default order rather than fail.
  if (order && !flags["order-by"] && !fields.includes(order.split(" ")[0])) order = undefined;
  const limit = def.single ? 1 : positiveInt(flags.limit ?? def.limit ?? DEFAULT_LIMIT);
  const query = `SELECT ${fields.join(", ")} FROM ${def.from}${where.length ? ` WHERE ${where.join(" AND ")}` : ""}${order ? ` ORDER BY ${order}` : ""} LIMIT ${limit}`;
  return { query, fields, limit, period, notes };
}

function positiveInt(v) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw usageErr(`--limit must be a positive integer, got \`${v}\``);
  return n;
}

// ---- HTTP ----------------------------------------------------------------------------------------------------------

const HINTS = {
  queryError: [`Run \`${BIN} fields <resource>\` for valid field names`, "GAQL grammar: https://developers.google.com/google-ads/api/docs/query/grammar"],
  authenticationError: [`The token was rejected: run \`${BIN} auth login\`, or refresh GOOGLE_ADS_ACCESS_TOKEN`],
  USER_PERMISSION_DENIED: ["This login cannot read that account directly. For an account under a manager (MCC), set GOOGLE_ADS_LOGIN_CUSTOMER_ID (or \"login_customer_id\" in the credentials file) to the manager's id"],
  DEVELOPER_TOKEN_NOT_APPROVED: ["The developer token has test access only, so it can read test accounts only. Apply for Basic access at https://ads.google.com/aw/apicenter"],
  DEVELOPER_TOKEN_PROHIBITED: ["The developer token is not allowed for this Google Cloud project: check it at https://ads.google.com/aw/apicenter"],
  CUSTOMER_NOT_ENABLED: ["The account is not active (cancelled, suspended or never set up)"],
  NOT_ADS_USER: [`The signed-in Google account has no Google Ads access: run \`${BIN} auth login\` with one that does`],
  quotaError: ["Rate or quota limit reached: wait and retry"],
};

export function apiError(status, data, text) {
  const e = (Array.isArray(data) ? data[0] : data)?.error ?? {};
  const failure = (e.details ?? []).find((d) => Array.isArray(d.errors));
  const first = failure?.errors?.[0];
  const [kind, reason] = first?.errorCode ? Object.entries(first.errorCode)[0] : [];
  const msg = failure ? failure.errors.map((x) => x.message).join("; ") : e.message || text.slice(0, 300) || `HTTP ${status}`;
  const help = HINTS[reason] ?? HINTS[kind] ?? (status === 401 ? HINTS.authenticationError : status === 429 ? HINTS.quotaError : []);
  return new AxiError(`Google Ads API ${status}: ${msg}${failure?.requestId ? ` (request id ${failure.requestId})` : ""}`, reason ?? e.status ?? `HTTP_${status}`, help);
}

function apiBase(env) {
  return `https://googleads.googleapis.com/${env.GOOGLE_ADS_API_VERSION || API_VERSION}`;
}

async function api(ctx, path, body) {
  // One load (and at most one token refresh) per run, shared by parallel requests.
  const creds = await (ctx.cache.creds ??= loadCredentials({ env: ctx.env, fetchImpl: ctx.fetchImpl, path: ctx.credentials }));
  const headers = { Authorization: `Bearer ${creds.access_token}`, "developer-token": creds.developer_token, "Content-Type": "application/json" };
  if (creds.login_customer_id) headers["login-customer-id"] = creds.login_customer_id;
  let res;
  try {
    res = await ctx.fetchImpl(`${apiBase(ctx.env)}/${path}`, { method: body ? "POST" : "GET", headers, body: body ? JSON.stringify(body) : undefined });
  } catch (err) {
    throw new AxiError(`could not reach the Google Ads API: ${err.message}`, "NETWORK_ERROR", ["Check the connection and retry"]);
  }
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  if (!res.ok) throw apiError(res.status, data, text);
  return data;
}

// googleAds:search pages are 10,000 rows; follow nextPageToken until `limit` rows.
async function search(ctx, cid, query, { limit, totals }) {
  const rows = [];
  let total, summaryRow, pageToken;
  do {
    const body = { query, searchSettings: { returnTotalResultsCount: true, ...(totals ? { returnSummaryRow: true } : {}) }, ...(pageToken ? { pageToken } : {}) };
    const data = await api(ctx, `customers/${cid}/googleAds:search`, body);
    rows.push(...(data.results ?? []));
    total ??= data.totalResultsCount;
    summaryRow = data.summaryRow ?? summaryRow;
    pageToken = data.nextPageToken;
  } while (pageToken && rows.length < limit);
  return { rows: rows.slice(0, limit), total: total === undefined ? rows.length : Number(total), summaryRow };
}

// ---- output shaping ------------------------------------------------------------------------------------------------

const camel = (s) => s.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());

export function columns(fields, from, strip = []) {
  const drop = new Set([from, "metrics", "segments", ...strip]);
  const cols = fields.map((field) => {
    const parts = field.split(".");
    const base = parts.length > 1 && drop.has(parts[0]) ? parts.slice(1) : parts;
    const last = parts[parts.length - 1];
    const micros = last.endsWith("_micros") || (parts[0] === "metrics" && MICRO_METRICS.has(last));
    const key = (k) => k.join("_").replace(/_micros$/, "");
    return { field, key: key(base), full: key(parts), micros, metric: parts[0] === "metrics" };
  });
  const seen = {};
  for (const c of cols) seen[c.key] = (seen[c.key] ?? 0) + 1;
  for (const c of cols) if (seen[c.key] > 1 && c.field.split(".")[0] !== from) c.key = c.full;
  return cols;
}

function cell(value, col) {
  if (value === undefined || value === null) return col.metric ? 0 : null; // the API omits zero metrics
  if (col.micros) return Math.round(Number(value) / 1e4) / 100;
  if (col.metric && typeof value === "string" && value !== "" && !isNaN(value)) return Number(value);
  if (Array.isArray(value)) return value.map((v) => (v && typeof v === "object" ? v.text ?? JSON.stringify(v) : v)).join(value.some((v) => v?.text) ? " | " : ", ");
  if (typeof value === "object") return JSON.stringify(value);
  return value;
}

export function flatten(row, cols) {
  const out = {};
  for (const c of cols) out[c.key] = cell(c.field.split(".").reduce((o, p) => o?.[camel(p)], row), c);
  return out;
}

function truncate(value, full) {
  if (full) return value;
  if (typeof value === "string" && value.length > TRUNCATE) return `${value.slice(0, TRUNCATE)}… (truncated, ${value.length} chars total)`;
  if (Array.isArray(value)) return value.map((v) => truncate(v, full));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, truncate(v, full)]));
  return value;
}

// The command line again with some flags replaced, for help[] hints.
function rerun(argv, set) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const n = argv[i].startsWith("--") ? argv[i].slice(2).split("=")[0] : undefined;
    if (n && (n in set || ("during" in set && (n === "start" || n === "end")))) {
      if (!argv[i].includes("=") && !BOOL.has(n)) i++;
      continue;
    }
    out.push(argv[i]);
  }
  for (const [k, v] of Object.entries(set)) out.push(`--${k}`, String(v));
  return `${BIN} ${out.map((a) => (/[\s'"%]/.test(a) ? JSON.stringify(a) : a)).join(" ")}`;
}

// `json` (--json only): { key, more, total } for rowsDoc.
function finish(out, { full, help, json }) {
  const shown = truncate(out, full);
  if (!full && JSON.stringify(shown).includes("(truncated,")) help.push("Add --full to see long text untruncated");
  if (help.length) shown.help = help.slice(0, 4);
  return json ? rowsDoc(shown, json.key, json) : shown;
}

// ---- report runner -------------------------------------------------------------------------------------------------

async function geoNames(ctx, cid, rows, key) {
  const ids = [...new Set(rows.map((r) => r[key]).filter((v) => /^\d+$/.test(String(v))))];
  if (!ids.length) return;
  try {
    const { rows: geo } = await search(ctx, cid, `SELECT geo_target_constant.id, geo_target_constant.name FROM geo_target_constant WHERE geo_target_constant.id IN (${ids.join(", ")})`, { limit: ids.length });
    const names = Object.fromEntries(geo.map((g) => [String(g.geoTargetConstant.id), g.geoTargetConstant.name]));
    for (const r of rows) {
      const entries = Object.entries(r);
      const i = entries.findIndex(([k]) => k === key);
      entries.splice(i + 1, 0, ["country", names[String(r[key])] ?? null]);
      Object.keys(r).forEach((k) => delete r[k]);
      Object.assign(r, Object.fromEntries(entries));
    }
  } catch (err) {
    process.stderr.write(`(country names unavailable: ${err.message})\n`);
  }
}

async function runReport(name, def, args, ctx) {
  if (args.includes("--help")) return reportHelp(name, def);
  const valid = reportFlags(def);
  const { flags, positional } = parseArgs(name, args, valid);
  const { cid, ids } = splitPositional(name, positional, (def.detail ?? []).map((d) => d[0]), ctx.env);
  const q = buildQuery(def, flags, ids);
  if (flags["dry-run"]) return { dry_run: "nothing was sent", request: `POST ${apiBase(ctx.env)}/customers/${cid}/googleAds:search`, gaql: q.query };
  ctx = { ...ctx, credentials: flags.credentials };
  const totals = def.metrics && !def.noTotals;
  const { rows, total, summaryRow } = await search(ctx, cid, q.query, { limit: q.limit, totals });
  const cols = columns(q.fields, def.from, def.strip);
  const shaped = rows.map((r) => flatten(r, cols));
  if (def.geoNames && shaped.length) await geoNames(ctx, cid, shaped, cols.find((c) => c.field === def.geoNames)?.key);
  const listKey = name.replace(/-/g, "_");
  const json = ctx.json && { key: listKey, more: total > shaped.length, total };
  const help = [];
  const next = (def.next ?? []).map((n) => `Run \`${BIN} ${n.replace("{cid}", cid)}\``);

  if (def.single) {
    if (!shaped.length) {
      throw new AxiError(`${name} not found: no ${(def.detail ?? []).map(([n], i) => `${n} ${ids[i]}`).join(", ")} in account ${cid}`, "NOT_FOUND", [
        `Run \`${BIN} ${name === "customer" ? "customers" : `${name === "ad" ? "ads" : `${name}s`} ${cid}`}\` to list valid ids`,
      ]);
    }
    const out = { [listKey]: shaped[0] };
    if (cols.some((c) => c.micros)) out.money = MONEY_NOTE;
    return finish(out, { full: flags.full, help: next, json });
  }

  const out = { customer: cid };
  if (q.period) out.period = q.period;
  if (!shaped.length) {
    const why = [q.period, ...q.notes].filter(Boolean).join(", ");
    out[listKey] = `0 rows for account ${cid}${why ? ` (${why})` : ""}`;
    if (def.metrics) help.push(`Run \`${rerun(ctx.argv, { during: "LAST_MONTH" })}\` or pass --start/--end for another period`);
    if (q.notes.length) help.push(`Add --status ALL to include removed items`);
  } else {
    out.count = total > shaped.length ? `${shaped.length} of ${total} total` : shaped.length;
    out[listKey] = shaped;
    if (summaryRow) out.totals = flatten(summaryRow, cols.filter((c) => c.metric));
    if (total > shaped.length) help.push(`Run \`${rerun(ctx.argv, { limit: Math.min(total, q.limit * 5) })}\` for more rows`);
    help.push(...next.slice(0, 2));
  }
  if (shaped.length && cols.some((c) => c.micros)) out.money = MONEY_NOTE;
  return finish(out, { full: flags.full, help, json });
}

function reportHelp(name, def) {
  const pos = ["<customer-id>", ...(def.detail ?? []).map(([n]) => `<${n}>`)].join(" ");
  const flags = Object.fromEntries(Object.entries(reportFlags(def)).map(([k, v]) => [`--${k}`, v]));
  const ex = `${BIN} ${name} 1234567890${(def.detail ?? []).map(() => " 111").join("")}`;
  const examples = [ex];
  if (def.metrics) examples.push(`${ex} --during LAST_7_DAYS`, `${ex} --start 2026-01-01 --end 2026-01-31 --segments date`);
  else if (def.status) examples.push(`${ex} --status ENABLED`);
  if (def.more?.length) examples.push(`${ex} --fields +${def.more.slice(0, 2).join(",")}`);
  return {
    command: name,
    description: def.summary,
    usage: `${BIN} ${name} ${pos} [--flag value]…`,
    gaql_resource: def.from,
    default_fields: def.fields.join(","),
    more_fields: def.more?.join(",") ?? "",
    flags,
    examples,
    help: [`Run \`${BIN} fields ${def.from}\` for every field of ${def.from}`],
  };
}

// ---- other commands ------------------------------------------------------------------------------------------------

async function listCustomers(ctx) {
  const data = await api(ctx, "customers:listAccessibleCustomers");
  return (data.resourceNames ?? []).map((r) => r.replace(/^customers\//, ""));
}

const CUSTOMERS_FLAGS = { details: "also fetch name, currency and manager flag per account (one request each, up to 50)", credentials: COMMON_FLAGS.credentials };

async function customersCommand(args, ctx) {
  if (args.includes("--help")) {
    return {
      command: "customers",
      description: "Accounts the signed-in Google login can read directly (customers:listAccessibleCustomers)",
      usage: `${BIN} customers [--details]`,
      flags: { "--details": CUSTOMERS_FLAGS.details, "--credentials": CUSTOMERS_FLAGS.credentials },
      examples: [`${BIN} customers`, `${BIN} customers --details`],
    };
  }
  const { flags, positional } = parseArgs("customers", args, CUSTOMERS_FLAGS);
  if (positional.length) throw usageErr(`unexpected argument: ${positional.join(" ")}`, [`Usage: ${BIN} customers [--details]`]);
  ctx = { ...ctx, credentials: flags.credentials };
  const ids = await listCustomers(ctx);
  if (!ids.length) return { customers: "0 accounts: this login has no direct access to any Google Ads account", help: ["Sign in with a Google account that has Google Ads access: `google-ads-axi auth login`"] };
  if (!flags.details) {
    return {
      count: ids.length,
      customers: ids.map((id) => ({ id })),
      help: [`Run \`${BIN} customers --details\` for names and currencies`, `Run \`${BIN} customer ${ids[0]}\``, `Run \`${BIN} account-hierarchy <manager-id>\` for accounts under a manager`],
    };
  }
  const cols = columns(REPORTS.customer.fields.slice(0, 5), "customer");
  const rows = await Promise.all(
    ids.slice(0, 50).map(async (id) => {
      try {
        const { rows } = await search(ctx, id, `SELECT ${REPORTS.customer.fields.slice(0, 5).join(", ")} FROM customer LIMIT 1`, { limit: 1 });
        return flatten(rows[0] ?? { customer: { id } }, cols);
      } catch (err) {
        return { id, descriptive_name: `error: ${err.code}`, currency_code: null, time_zone: null, manager: null };
      }
    }),
  );
  return { count: ids.length > 50 ? `50 of ${ids.length} total` : ids.length, customers: rows, help: [`Run \`${BIN} campaigns <id>\``, `Run \`${BIN} account-hierarchy <manager-id>\` to see a manager's sub-accounts`] };
}

const QUERY_FLAGS = { limit: `max rows when the GAQL has no LIMIT (default ${QUERY_LIMIT}; added to the query)`, full: COMMON_FLAGS.full, json: COMMON_FLAGS.json, "dry-run": COMMON_FLAGS["dry-run"], credentials: COMMON_FLAGS.credentials };

async function queryCommand(args, ctx) {
  if (args.includes("--help")) {
    return {
      command: "query",
      description: "Run any GAQL query (googleAds:search). Rows are flattened, money in micros is converted, the total count is shown",
      usage: `${BIN} query <customer-id> "<GAQL>" [--limit n]`,
      flags: Object.fromEntries(Object.entries(QUERY_FLAGS).map(([k, v]) => [`--${k}`, v])),
      examples: [
        `${BIN} query 1234567890 "SELECT campaign.name, metrics.clicks FROM campaign WHERE segments.date DURING LAST_7_DAYS ORDER BY metrics.clicks DESC"`,
        `${BIN} query 1234567890 "SELECT ad_group.name, metrics.ctr FROM ad_group WHERE campaign.id = 123 AND segments.date DURING LAST_30_DAYS" --limit 20`,
      ],
      help: [`Run \`${BIN} fields <resource>\` for field names`, "GAQL grammar: https://developers.google.com/google-ads/api/docs/query/grammar"],
    };
  }
  const { flags, positional } = parseArgs("query", args, QUERY_FLAGS);
  const { cid, ids } = splitPositional("query", positional, ["gaql"], ctx.env);
  let gaql = ids[0].trim();
  const m = /^\s*SELECT\s+(.+?)\s+FROM\s+([a-z_]+)/is.exec(gaql);
  if (!m) throw usageErr("GAQL must start with SELECT <fields> FROM <resource>", ['Example: "SELECT campaign.name FROM campaign"']);
  let limit;
  const lm = /\bLIMIT\s+(\d+)/i.exec(gaql);
  if (lm) limit = Number(lm[1]);
  else {
    limit = positiveInt(flags.limit ?? QUERY_LIMIT);
    const p = /\sPARAMETERS\s/i.exec(gaql);
    gaql = p ? `${gaql.slice(0, p.index)} LIMIT ${limit}${gaql.slice(p.index)}` : `${gaql} LIMIT ${limit}`;
  }
  if (flags["dry-run"]) return { dry_run: "nothing was sent", request: `POST ${apiBase(ctx.env)}/customers/${cid}/googleAds:search`, gaql };
  ctx = { ...ctx, credentials: flags.credentials };
  const { rows, total } = await search(ctx, cid, gaql, { limit });
  const cols = columns(listOf(m[1]), m[2]);
  const shaped = rows.map((r) => flatten(r, cols));
  const out = { customer: cid };
  const help = [];
  if (!shaped.length) out.rows = `0 rows for account ${cid}`;
  else {
    out.count = total > shaped.length ? `${shaped.length} of ${total} total` : shaped.length;
    out.rows = shaped;
    if (cols.some((c) => c.micros)) out.money = MONEY_NOTE;
    if (total > shaped.length) help.push(lm ? `Raise the LIMIT in the GAQL (${total} rows match)` : `Run \`${rerun(ctx.argv, { limit: Math.min(total, limit * 5) })}\` for more rows`);
  }
  if (!lm) out.limit = `LIMIT ${limit} added`;
  return finish(out, { full: flags.full, help, json: ctx.json && { key: "rows", more: total > shaped.length, total } });
}

const FIELDS_FLAGS = { limit: "max attribute rows (default 300)", full: COMMON_FLAGS.full, credentials: COMMON_FLAGS.credentials };

async function fieldsCommand(args, ctx) {
  if (args.includes("--help") || !args.filter((a) => !a.startsWith("--")).length) {
    return {
      command: "fields",
      description: "Field metadata from GoogleAdsFieldService: a resource's attributes and the metrics and segments it can select, or one field's details",
      usage: `${BIN} fields <resource|field>`,
      flags: Object.fromEntries(Object.entries(FIELDS_FLAGS).map(([k, v]) => [`--${k}`, v])),
      examples: [`${BIN} fields campaign`, `${BIN} fields metrics.cost_micros`, `${BIN} fields segments`],
      help: [`Field reference: https://developers.google.com/google-ads/api/fields/${API_VERSION}/overview`],
    };
  }
  const { flags, positional } = parseArgs("fields", args, FIELDS_FLAGS);
  if (positional.length !== 1 || !/^[a-z0-9_.]+$/.test(positional[0])) throw usageErr("give one resource or field name, e.g. `campaign` or `metrics.clicks`");
  ctx = { ...ctx, credentials: flags.credentials };
  const name = positional[0];
  const q = (query) => api(ctx, "googleAdsFields:search", { query });
  if (name.includes(".")) {
    const { results = [] } = await q(`SELECT name, category, data_type, selectable, filterable, sortable, is_repeated, enum_values, selectable_with WHERE name = '${name}'`);
    if (!results.length) throw new AxiError(`no field named ${name}`, "NOT_FOUND", [`Run \`${BIN} fields ${name.split(".")[0]}\` to list its fields`]);
    const f = results[0];
    return finish(
      { field: f.name, category: f.category, data_type: f.dataType, selectable: !!f.selectable, filterable: !!f.filterable, sortable: !!f.sortable, repeated: !!f.isRepeated, enum_values: (f.enumValues ?? []).join(", "), selectable_with: (f.selectableWith ?? []).join(", ") },
      { full: flags.full, help: [] },
    );
  }
  const limit = positiveInt(flags.limit ?? 300);
  const [attrs, res] = await Promise.all([
    q(`SELECT name, data_type, filterable, sortable WHERE name LIKE '${name}.%'`),
    q(`SELECT name, attribute_resources, metrics, segments WHERE name = '${name}'`),
  ]);
  const all = (attrs.results ?? []).sort((a, b) => a.name.localeCompare(b.name));
  const rows = all.slice(0, limit).map((f) => ({ name: f.name, data_type: f.dataType, filterable: !!f.filterable, sortable: !!f.sortable }));
  if (!rows.length) throw new AxiError(`no fields found for \`${name}\``, "NOT_FOUND", ["Resource names are snake_case, e.g. campaign, ad_group, keyword_view, search_term_view"]);
  const total = all.length;
  const out = { resource: name, count: total > rows.length ? `${rows.length} of ${total} total` : rows.length, fields: rows };
  const r = res.results?.[0];
  if (r) {
    out.attributed_resources = (r.attributeResources ?? []).join(", ");
    out.metrics = `${(r.metrics ?? []).length} selectable: ${(r.metrics ?? []).join(", ")}`;
    out.segments = `${(r.segments ?? []).length} selectable: ${(r.segments ?? []).join(", ")}`;
  }
  return finish(out, { full: flags.full, help: [`Run \`${BIN} query <customer-id> "SELECT ${rows.slice(0, 2).map((x) => x.name).join(", ")} FROM ${name}"\``] });
}

const LOGIN_FLAGS = {
  "developer-token": "Google Ads developer token (or GOOGLE_ADS_DEVELOPER_TOKEN)",
  "client-id": "OAuth2 client id, Desktop app (or GOOGLE_ADS_CLIENT_ID)",
  "client-secret": "OAuth2 client secret (or GOOGLE_ADS_CLIENT_SECRET)",
  "login-customer-id": "manager (MCC) id to send as login-customer-id, saved in the file",
  port: "local callback port (default 0 = any free port)",
  "no-browser": "print the authorization URL to stderr instead of opening a browser",
  manual: "no browser on this machine: print a sign-in link to open on any device (step 1 of 2)",
  code: "step 2: the URL the browser landed on after --manual (or just its code)",
  credentials: "where to save (default ~/.config/google-ads-cli/credentials.json)",
};

async function authCommand(args, ctx) {
  const [sub, ...rest] = args;
  if (sub === "login") {
    if (rest.includes("--help")) {
      return {
        command: "auth login",
        description: "Authorize with Google in the browser (once) and save OAuth2 credentials; tokens refresh automatically afterwards",
        usage: `${BIN} auth login --developer-token <t> --client-id <id> --client-secret <s>`,
        flags: Object.fromEntries(Object.entries(LOGIN_FLAGS).map(([k, v]) => [`--${k}`, v])),
        examples: [`${BIN} auth login --developer-token T --client-id ID --client-secret S`, `${BIN} auth login --no-browser --login-customer-id 1234567890`],
      };
    }
    const { flags, positional } = parseArgs("auth login", rest, LOGIN_FLAGS);
    if (positional.length) throw usageErr(`unexpected argument: ${positional.join(" ")}`);
    return login({ env: ctx.env, fetchImpl: ctx.fetchImpl, flags });
  }
  if (sub === "--help" || rest.includes("--help")) {
    return {
      command: "auth",
      description: "Where credentials come from (no secrets shown), or sign in with `auth login`",
      usage: `${BIN} auth [status] [--credentials <file>] | ${BIN} auth login --help`,
      examples: [`${BIN} auth`, `${BIN} auth login --developer-token T --client-id ID --client-secret S`],
    };
  }
  if (sub && !sub.startsWith("--") && sub !== "status") throw usageErr(`unknown auth command \`${sub}\``, ["auth commands: status, login"]);
  const { flags } = parseArgs("auth", sub === "status" ? rest : args, { credentials: COMMON_FLAGS.credentials });
  const auth = describeAuth(ctx.env, flags.credentials);
  return { auth, api_version: ctx.env.GOOGLE_ADS_API_VERSION || API_VERSION, help: auth.source === "missing" ? MISSING_HELP(credentialsPath(ctx.env, flags.credentials)) : [`Run \`${BIN} customers\` to test the credentials`, `Run \`${BIN} auth login --help\` to sign in again`] };
}

async function home(ctx) {
  const auth = describeAuth(ctx.env);
  const out = { auth, api_version: ctx.env.GOOGLE_ADS_API_VERSION || API_VERSION };
  if (auth.source === "missing") {
    out.accounts = "not checked: no credentials";
    out.help = MISSING_HELP(credentialsPath(ctx.env));
    return out;
  }
  try {
    const ids = await listCustomers(ctx);
    out.accounts = ids.length ? { count: ids.length, ids: ids.slice(0, 20).join(", ") + (ids.length > 20 ? ", …" : "") } : "0 accounts reachable with this login";
    out.help = [
      ids.length ? `Run \`${BIN} campaigns ${ids[0]}\` or \`${BIN} campaign-stats ${ids[0]}\`` : `Run \`${BIN} auth login\` with a Google account that has Google Ads access`,
      `Run \`${BIN} customers --details\` for account names`,
      `Run \`${BIN} --help\` for every report`,
    ];
  } catch (err) {
    out.accounts = `error: ${err.message}`;
    out.help = err.suggestions?.length ? err.suggestions : [`Run \`${BIN} auth login\``];
  }
  return out;
}

const groups = {
  account: ["customer", "account-hierarchy", "account-stats", "billing"],
  structure: ["campaigns", "campaign", "campaign-budgets", "bidding-strategies", "ad-groups", "ad-group", "ads", "ad", "keywords", "negative-keywords", "user-lists", "assets", "extensions", "asset-groups", "asset-group-assets", "conversion-actions", "recommendations"],
  performance: Object.keys(REPORTS).filter((k) => REPORTS[k].metrics && k !== "account-stats"),
  history: ["change-history", "change-status"],
};
const TOP_HELP = `usage: ${BIN} <command> <customer-id> [<id>…] [--flag value]…
       ${BIN}                       home: auth status and accessible accounts
       ${BIN} <command> --help      flags, defaults, fields, examples
read-only Google Ads API (${API_VERSION}); output is TOON; money is converted from micros to account currency
accounts:    customers [--details], ${groups.account.join(", ")}
structure:   ${groups.structure.join(", ")}
performance: ${groups.performance.join(", ")}   (default --during LAST_30_DAYS)
history:     ${groups.history.join(", ")}
gaql:        query <customer-id> "<GAQL>", fields <resource|field>
auth:        auth [status], auth login
aliases:     ${Object.entries(ALIASES).map(([a, t]) => `${a}=${t}`).join(", ")}
report flags: --limit, --fields (+a,b appends), --where, --order-by, --status, --full, --json, --dry-run, --credentials
env: GOOGLE_ADS_DEVELOPER_TOKEN, GOOGLE_ADS_REFRESH_TOKEN/CLIENT_ID/CLIENT_SECRET or GOOGLE_ADS_ACCESS_TOKEN,
     GOOGLE_ADS_LOGIN_CUSTOMER_ID, GOOGLE_ADS_CUSTOMER_ID (default account), GOOGLE_ADS_CREDENTIALS, GOOGLE_ADS_API_VERSION
`;

export async function main({ argv = process.argv.slice(2), env = process.env, fetchImpl = globalThis.fetch, stdout } = {}) {
  const base = { env, fetchImpl, argv, cache: {}, json: wantsJson(argv) };
  const commands = {
    customers: (args) => customersCommand(args, base),
    query: (args) => queryCommand(args, base),
    fields: (args) => fieldsCommand(args, base),
    auth: (args) => authCommand(args, base),
  };
  for (const [name, def] of Object.entries(REPORTS)) commands[name] = (args) => runReport(name, def, args, base);
  for (const [alias, target] of Object.entries(ALIASES)) commands[alias] = (args) => runReport(target, REPORTS[target], args, base);
  // Shadows axi-sdk-js's own update, which installs whatever npm has under this name; this CLI is not published there.
  commands.update = () => ({ update: "from the repository, not npm", steps: ["In your clone of martech-ai-skills-and-tools: `git pull`", `Then in CLI/${BIN}: \`npm install\``] });
  await runAxiCli({
    description: "Read-only Google Ads API for agents: campaigns, ads, keywords, search terms, conversions, GAQL",
    version: VERSION,
    argv,
    stdout,
    topLevelHelp: TOP_HELP,
    home: () => home(base),
    commands,
    ...(base.json && jsonOptions(argv, commands)),
  });
}
