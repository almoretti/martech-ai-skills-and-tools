// ga4-axi: an AXI for Google Analytics 4: ready-made and custom reports (Data API v1beta), realtime, field search and
// compatibility checks, plus property settings (Admin API v1beta). Read-only: no command writes anything.
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AxiError, runAxiCli } from "axi-sdk-js";
import { VERSION } from "./version.js";

const BIN = "ga4-axi";
const DATA = "https://analyticsdata.googleapis.com/v1beta";
const ADMIN = "https://analyticsadmin.googleapis.com/v1beta";
const SCOPE = "https://www.googleapis.com/auth/analytics.readonly";
const DEFAULT_LIMIT = 50;
const DEFAULT_DAYS = 28;
const PAGE = 250000; // the Data API's row cap per request
const ADMIN_PAGE = 200; // the Admin API's cap per page
const MAX_WAIT = 60; // seconds; a longer Retry-After is not worth holding the caller for
const RETRYABLE = new Set([429, 500, 502, 503, 504]);
const STRING_OPS = { equals: "EXACT", contains: "CONTAINS", begins: "BEGINS_WITH", ends: "ENDS_WITH", regex: "PARTIAL_REGEXP" };
const NUMBER_OPS = { "=": "EQUAL", "<": "LESS_THAN", "<=": "LESS_THAN_OR_EQUAL", ">": "GREATER_THAN", ">=": "GREATER_THAN_OR_EQUAL" };
const MANUAL_REDIRECT = "http://127.0.0.1:8765";
const CONFIG_PATH = (env) => join(env.GA4_CONFIG_DIR || join(homedir(), ".config", "ga4-axi"), "credentials.json");

// ---- auth ----------------------------------------------------------------------------------------------------------

function savedConfig(env) {
  let text;
  try {
    text = readFileSync(CONFIG_PATH(env), "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return {};
    throw new AxiError(`cannot read ${CONFIG_PATH(env)}: ${err.message}`, "AUTH_ERROR");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new AxiError(`${CONFIG_PATH(env)} is not valid JSON`, "AUTH_ERROR", [`Delete the file and run \`${BIN} auth login\` again`]);
  }
}

function authSource(env) {
  if (env.GA4_SERVICE_ACCOUNT_KEY) return { kind: "service-account", file: env.GA4_SERVICE_ACCOUNT_KEY };
  if (env.GA4_OAUTH_TOKEN) return { kind: "oauth-user", file: env.GA4_OAUTH_TOKEN };
  if (savedConfig(env).refresh_token) return { kind: "oauth-user", file: CONFIG_PATH(env) };
  return { kind: "adc" };
}

// The headers Google's library would send: the bearer token, and x-goog-user-project when the credentials name a quota
// project (gcloud's user credentials do, and the Analytics APIs refuse them without it).
export async function googleHeaders(env) {
  const { GoogleAuth, UserRefreshClient } = await import("google-auth-library");
  const src = authSource(env);
  const scopes = [SCOPE];
  try {
    if (src.kind === "oauth-user") {
      const c = JSON.parse(readFileSync(src.file, "utf8"));
      const client = new UserRefreshClient({ clientId: c.client_id, clientSecret: c.client_secret, refreshToken: c.refresh_token });
      client.quotaProjectId = c.quota_project_id;
      return Object.fromEntries(await client.getRequestHeaders());
    }
    const auth = new GoogleAuth(src.kind === "service-account" ? { keyFile: src.file, scopes } : { scopes });
    return Object.fromEntries(await (await auth.getClient()).getRequestHeaders());
  } catch (err) {
    throw new AxiError(`no usable Google credentials (${src.kind}${src.file ? `: ${src.file}` : ""}): ${err.message}`, "AUTH_ERROR", [
      `Run \`${BIN} auth login --client-id <id> --client-secret <secret>\``,
      "or set GA4_SERVICE_ACCOUNT_KEY=<service-account.json> (add the service account as a Viewer of the property)",
    ]);
  }
}

// ---- HTTP ----------------------------------------------------------------------------------------------------------

async function request(ctx, method, url, body) {
  const authHeaders = await (ctx.authHeaders ??= ctx.getAuthHeaders(ctx.env)); // one token serves the whole run
  for (let attempt = 0; ; attempt++) {
    let res;
    let text;
    try {
      res = await ctx.fetchImpl(url, {
        method,
        headers: { ...authHeaders, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      text = await res.text();
    } catch (err) {
      if (attempt < 3) {
        await ctx.sleep(2 ** attempt * 1000);
        continue;
      }
      throw new AxiError(`could not reach the Google Analytics API: ${err.message}`, "NETWORK_ERROR", ["Check the connection and retry"]);
    }
    if (RETRYABLE.has(res.status) && attempt < 4) {
      const wait = Math.min(Number(res.headers?.get?.("retry-after")) || 2 ** attempt, MAX_WAIT);
      process.stderr.write(`retry ${attempt + 1}: HTTP ${res.status}, waiting ${wait}s\n`);
      await ctx.sleep(wait * 1000);
      continue;
    }
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      if (res.ok) throw new AxiError(`Google Analytics API sent a reply that is not JSON: ${text.slice(0, 300)}`, "BAD_RESPONSE");
    }
    if (res.ok) return data;
    const msg = data.error?.message || text.slice(0, 300) || `HTTP ${res.status}`;
    const help = [];
    if (res.status === 401) help.push(`Credentials were rejected: run \`${BIN} auth login\` again`);
    if (res.status === 403) help.push(`Run \`${BIN} properties\` to see the properties this account can read`, "Enable the Google Analytics Data API and Admin API in the credentials' Cloud project");
    if (res.status === 400) help.push(`Search field names with \`${BIN} fields <property> <text>\`; test a combination with \`${BIN} check --help\``);
    if (res.status === 429) help.push("The property's API quota is used up: wait for the hour (or day) to pass, or ask for fewer rows and days");
    throw new AxiError(`Google Analytics API ${res.status}: ${msg}`, `HTTP_${res.status}`, help);
  }
}

async function adminList(ctx, path, key) {
  const items = [];
  let pageToken;
  do {
    const query = new URLSearchParams({ pageSize: String(ADMIN_PAGE), ...(pageToken ? { pageToken } : {}) });
    const data = await request(ctx, "GET", `${ADMIN}/${path}?${query}`);
    items.push(...(data[key] ?? []));
    pageToken = data.nextPageToken;
  } while (pageToken);
  return items;
}

// ---- arguments -----------------------------------------------------------------------------------------------------

const usage = (message, help) => new AxiError(message, "VALIDATION_ERROR", help);
const RANGE = { start: "string", end: "string", days: "string" };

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
    if (!Object.hasOwn(valid, name)) {
      throw usage(`unknown flag --${name} for \`${where}\``, [`valid flags: ${Object.keys(valid).map((f) => `--${f}`).join(", ") || "none"}`, `Run \`${BIN} ${where} --help\``]);
    }
    if (valid[name] === "boolean") value = value ?? "true";
    else if (value === undefined) value = args[++i];
    if (value === undefined) throw usage(`--${name} needs a value`, [`Run \`${BIN} ${where} --help\``]);
    if (valid[name] === "list") (flags[name] ??= []).push(value);
    else flags[name] = value;
  }
  return { flags, positional };
}

// The property comes first (`123456789` or `properties/123456789`); GA4_PROPERTY stands in when it is left out.
const PROPERTY = /^(?:properties\/)?(\d+)$/;
function takeProperty(ctx, positional) {
  const given = PROPERTY.test(positional[0] ?? "") ? positional.shift() : ctx.env.GA4_PROPERTY;
  const id = String(given ?? "").match(PROPERTY)?.[1];
  if (id) return `properties/${id}`;
  const wrong = given || positional[0];
  throw usage(wrong ? `\`${wrong}\` is not a property id` : "no property given", [
    `Pass the numeric property id first (\`123456789\` or \`properties/123456789\`, not the G- measurement id) or set GA4_PROPERTY; run \`${BIN} properties\` to list them`,
  ]);
}

function parse(ctx, args, valid, where) {
  const { flags, positional } = parseArgs(args, valid, where);
  const property = takeProperty(ctx, positional);
  if (positional.length) throw usage(`unexpected argument: ${positional.join(" ")}`, [`Run \`${BIN} ${where} --help\``]);
  return { flags, property };
}

function positiveInt(flags, name, fallback) {
  const n = Number(flags[name] ?? fallback);
  if (!Number.isInteger(n) || n < 1) throw usage(`--${name} must be a positive integer`);
  return n;
}

const names = (value) => [...new Set((value ?? "").split(",").map((s) => s.trim()).filter(Boolean))];

// ---- dates ---------------------------------------------------------------------------------------------------------

// Relative dates go to Google as they are, so "yesterday" is a day in the property's own time zone.
const iso = (d) => d.toISOString().slice(0, 10);
const shift = (date, days) => iso(new Date(Date.parse(date) + days * 864e5));
const daysAgo = (d) => (d === "today" ? 0 : d === "yesterday" ? 1 : /^\d+daysAgo$/.test(d) ? parseInt(d, 10) : null);
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && shift(s, 0) === s;

function range(flags) {
  for (const k of ["start", "end"]) {
    if (flags[k] !== undefined && !isDate(flags[k]) && daysAgo(flags[k]) === null) throw usage(`--${k} must be YYYY-MM-DD, today, yesterday or NdaysAgo, got \`${flags[k]}\``);
  }
  if (flags.start && flags.days) throw usage("--days sets the start date: use it without --start");
  const days = positiveInt(flags, "days", DEFAULT_DAYS);
  const endDate = flags.end ?? "yesterday";
  const back = daysAgo(endDate);
  const startDate = flags.start ?? (back === null ? shift(endDate, -(days - 1)) : `${back + days - 1}daysAgo`);
  const from = daysAgo(startDate);
  if (from !== null && back !== null ? from < back : from === null && back === null && startDate > endDate) throw usage("--start is after --end");
  return { startDate, endDate };
}

function previous({ startDate, endDate }) {
  const [from, to] = [daysAgo(startDate), daysAgo(endDate)];
  if (from !== null && to !== null) {
    const len = from - to + 1;
    return { startDate: `${from + len}daysAgo`, endDate: `${to + len}daysAgo` };
  }
  if (from !== null || to !== null) throw usage("compare needs both dates written the same way", ["Pass --start and --end as YYYY-MM-DD, or use --days"]);
  const len = Math.round((Date.parse(endDate) - Date.parse(startDate)) / 864e5) + 1;
  return { startDate: shift(startDate, -len), endDate: shift(startDate, -1) };
}

function showRange({ startDate, endDate }, timeZone) {
  if (!timeZone) return `${startDate} to ${endDate}`;
  const today = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const [a, b] = [startDate, endDate].map((d) => (daysAgo(d) === null ? d : shift(today, -daysAgo(d))));
  return `${a} to ${b} (${timeZone})`;
}

// ---- filters and order ---------------------------------------------------------------------------------------------

// A word operator filters a dimension, a sign filters a metric:
// --filter "country equals France" | "pagePath !contains /blog/" | "deviceCategory in mobile,tablet" | "sessions >= 100"
function parseFilters(list = [], metrics) {
  const dimensionFilters = [];
  const metricFilters = [];
  for (const f of list) {
    const m = f.match(/^(\S+)\s+(!?)(\S+)\s+([\s\S]+)$/);
    const [, fieldName, not, op, value] = m ?? [];
    let filter;
    if (m && Object.hasOwn(STRING_OPS, op)) filter = { fieldName, stringFilter: { matchType: STRING_OPS[op], value } };
    else if (m && op === "in") filter = { fieldName, inListFilter: { values: names(value) } };
    else if (m && Object.hasOwn(NUMBER_OPS, op) && value.trim() && Number.isFinite(Number(value))) {
      if (!metrics.includes(fieldName)) throw usage(`--filter \`${f}\` needs ${fieldName} among the metrics`, [`metrics here: ${metrics.join(", ")}`, `Use \`${BIN} report\` with --metrics to choose others`]);
      const n = Number(value);
      filter = { fieldName, numericFilter: { operation: NUMBER_OPS[op], value: Number.isSafeInteger(n) ? { int64Value: String(n) } : { doubleValue: n } } };
    } else {
      throw usage(`bad --filter \`${f}\``, [
        `Dimensions: "<dimension> <operator> <text>", operators ${[...Object.keys(STRING_OPS), "in"].join("|")}, with ! in front to negate`,
        `Metrics: "<metric> <sign> <number>", signs ${Object.keys(NUMBER_OPS).join("|")}, with ! in front to negate`,
        `e.g. --filter "country equals France" --filter "sessions >= 100"`,
      ]);
    }
    (filter.numericFilter ? metricFilters : dimensionFilters).push(not ? { notExpression: { filter } } : { filter });
  }
  return { dimensionFilters, metricFilters };
}

const and = (expressions) => ({ andGroup: { expressions } });

function parseOrder(list, dimensions, metrics) {
  return list.map((o) => {
    const [field, direction, extra] = o.trim().split(/\s+/);
    const isMetric = metrics.includes(field);
    if ((!isMetric && !dimensions.includes(field)) || extra || ![undefined, "asc", "desc"].includes(direction)) {
      throw usage(`bad --order-by \`${o}\``, [`Write "<field> [asc|desc]" with a field of this report: ${[...dimensions, ...metrics].join(", ")}`]);
    }
    const desc = direction ? direction === "desc" : isMetric;
    return isMetric ? { metric: { metricName: field }, desc } : { dimension: { dimensionName: field }, desc };
  });
}

// ---- reports -------------------------------------------------------------------------------------------------------

const TRAFFIC = ["sessions", "activeUsers", "engagementRate", "keyEvents", "totalRevenue"];
const REPORTS = {
  overview: { description: "Property totals and the daily trend", dimensions: ["date"], metrics: ["activeUsers", "newUsers", "sessions", "engagementRate", "screenPageViews", "keyEvents", "totalRevenue"], order: "date", limit: 400 },
  channels: { description: "Sessions by default channel group", dimensions: ["sessionDefaultChannelGroup"], metrics: TRAFFIC },
  "source-medium": { description: "Sessions by source / medium", dimensions: ["sessionSourceMedium"], metrics: TRAFFIC },
  campaigns: { description: "Sessions by campaign", dimensions: ["sessionCampaignName"], metrics: TRAFFIC },
  "landing-pages": { description: "Sessions by landing page (path and query string)", dimensions: ["landingPagePlusQueryString"], metrics: TRAFFIC },
  pages: { description: "Views by page path", dimensions: ["pagePath"], metrics: ["screenPageViews", "activeUsers", "userEngagementDuration", "keyEvents"] },
  events: { description: "Events by count", dimensions: ["eventName"], metrics: ["eventCount", "totalUsers", "eventCountPerUser"] },
  "key-events": { description: "Key events (conversions) by count", dimensions: ["eventName"], metrics: ["keyEvents", "totalUsers", "totalRevenue"], filter: "isKeyEvent equals true" },
  devices: { description: "Sessions by device category", dimensions: ["deviceCategory"], metrics: TRAFFIC },
  countries: { description: "Sessions by country", dimensions: ["country"], metrics: TRAFFIC },
};
const REALTIME = { dimensions: ["unifiedScreenName"], metrics: ["activeUsers", "screenPageViews"] };
const COMPARE = { by: "sessionDefaultChannelGroup", metrics: ["sessions", "activeUsers", "keyEvents", "totalRevenue"] };

const fields = (dimensions, metrics) => ({ dimensions: dimensions.map((name) => ({ name })), metrics: metrics.map((name) => ({ name })) });
// Without data a count is 0, but a rate or average is unknown.
const RATIO = /Rate|[Aa]verage|Per[A-Z]|^returnOn/;
const noData = (metric) => (RATIO.test(metric) ? null : 0);
const number = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v) * 1e4) / 1e4 : v);

function buildBody({ dimensions, metrics, filters = [], order }) {
  const { dimensionFilters, metricFilters } = parseFilters(filters, metrics);
  const body = { ...fields(dimensions, metrics), orderBys: parseOrder(order, dimensions, metrics) };
  if (dimensionFilters.length) body.dimensionFilter = and(dimensionFilters);
  if (metricFilters.length) body.metricFilter = and(metricFilters);
  return body;
}

// Core reports page with offset; the realtime method has none, so it stops at one request.
async function runReport(ctx, property, method, body, limit) {
  const rows = [];
  const responses = [];
  if (limit > PAGE) {
    // ties would let a row appear on two pages, or on none
    const ordered = body.orderBys.map((o) => o.dimension?.dimensionName);
    body = { ...body, orderBys: [...body.orderBys, ...body.dimensions.filter((d) => !ordered.includes(d.name)).map((d) => ({ dimension: { dimensionName: d.name } }))] };
  }
  let rowCount = 0;
  do {
    const page = { limit: String(Math.min(PAGE, limit - rows.length)), ...(rows.length ? { offset: String(rows.length) } : {}) };
    const data = await request(ctx, "POST", `${DATA}/${property}:${method}`, { ...body, ...page });
    responses.push(data);
    rowCount = data.rowCount ?? 0;
    if (!data.rows?.length) break;
    for (const r of data.rows) {
      rows.push({
        ...Object.fromEntries(body.dimensions.map((d, i) => [d.name, r.dimensionValues?.[i]?.value])),
        ...Object.fromEntries(body.metrics.map((m, i) => [m.name, number(r.metricValues?.[i]?.value)])),
      });
    }
  } while (method === "runReport" && rows.length < limit && rows.length < rowCount);
  return { rows, rowCount, responses };
}

// The property's own totals: adding rows up would count a user once per row. A metric filter works on rows, so it
// has no meaning here.
async function runTotals(ctx, property, method, body) {
  const { metricFilter, ...rest } = body;
  const { rows, responses } = await runReport(ctx, property, method, { ...rest, dimensions: [], orderBys: [] }, 1);
  return { totals: rows[0] ?? Object.fromEntries(body.metrics.map((m) => [m.name, noData(m.name)])), responses };
}

function warningsFrom(responses) {
  const out = new Set();
  for (const { metadata: m = {} } of responses) {
    for (const s of m.samplingMetadatas ?? []) {
      const [read, all] = [Number(s.samplesReadCount), Number(s.samplingSpaceSize)];
      out.add(`sampled: based on ${read} of ${all} events${all ? ` (${Math.round((read / all) * 1000) / 10}%)` : ""}; a shorter range may avoid it`);
    }
    if (m.subjectToThresholding) out.add("thresholding: Google may have withheld rows with few users, so rows can be missing and totals low");
    if (m.dataLossFromOtherRow) out.add(`data loss: rare values are grouped into an "(other)" row, so some rows are missing; fewer dimensions or days may avoid it`);
    const restricted = (m.schemaRestrictionResponse?.activeMetricRestrictions ?? []).map((r) => `${r.metricName}${r.restrictedMetricTypes?.length ? ` (${r.restrictedMetricTypes.join(", ")})` : ""}`);
    if (restricted.length) out.add(`restricted: this account may not see ${restricted.join(", ")}; Google sends 0 in place of the real figures`);
    for (const t of m.dataTruncationReasons ?? []) {
      const ranges = (t.dataTruncationDateRanges ?? []).map((r) => `${r.startDate} to ${r.endDate}`);
      const parts = [
        (t.dataTruncationType ?? "").replace("DATA_TRUNCATION_TYPE_", "") || "UNSPECIFIED",
        t.dataTruncationMessage,
        t.dataTruncationDate && `data before ${t.dataTruncationDate} is cut off`,
        ranges.length && `cut off: ${ranges.join(", ")}`,
      ];
      out.add(`truncated: ${parts.filter(Boolean).join("; ")}`);
    }
  }
  return [...out];
}

async function report(ctx, where, args, def) {
  const custom = !def.metrics || where === "realtime";
  const valid = { ...(where === "realtime" ? {} : RANGE), ...(custom ? { dimensions: "string", metrics: "string" } : {}), filter: "list", "order-by": "list", limit: "string" };
  const { flags, property } = parse(ctx, args, valid, where);
  const dimensions = flags.dimensions === undefined ? (def.dimensions ?? []) : names(flags.dimensions);
  const metrics = flags.metrics === undefined ? (def.metrics ?? []) : names(flags.metrics);
  if (!metrics.length) throw usage("--metrics needs at least one metric", [`e.g. \`${BIN} ${where} <property> --dimensions country --metrics sessions,keyEvents\``]);
  const order = flags["order-by"] ?? [def.order ?? metrics[0]];
  const body = buildBody({ dimensions, metrics, filters: [...(def.filter ? [def.filter] : []), ...(flags.filter ?? [])], order });
  const limit = positiveInt(flags, "limit", def.limit ?? DEFAULT_LIMIT);
  const method = where === "realtime" ? "runRealtimeReport" : "runReport";
  if (where === "realtime" && limit > PAGE) throw usage(`--limit for realtime stops at ${PAGE}: that API has no further pages`);
  if (where !== "realtime") body.dateRanges = [range(flags)];

  const [main, sum] = await Promise.all([runReport(ctx, property, method, body, limit), dimensions.length ? runTotals(ctx, property, method, body) : null]);
  const responses = [...main.responses, ...(sum?.responses ?? [])];
  const meta = responses.find((r) => r.metadata)?.metadata ?? {};
  const out = { property, report: def.description, range: body.dateRanges ? showRange(body.dateRanges[0], meta.timeZone) : "last 30 minutes" };
  if (meta.currencyCode) out.currency = meta.currencyCode;
  const warnings = warningsFrom(responses);
  if (warnings.length) out.warnings = warnings;
  if (sum) out.totals = sum.totals;
  if (sum && body.metricFilter) out.totals_note = "totals leave the metric filter out: it applies to rows only";
  if (!main.rows.length) {
    out.rows = `0 rows for ${property} in this range${flags.filter ? " with these filters" : ""}${meta.emptyReason ? ` (${meta.emptyReason})` : ""}`;
    return out;
  }
  out.count = main.rowCount > main.rows.length ? `${main.rows.length} of ${main.rowCount}` : main.rows.length;
  out.rows = main.rows;
  const help = [];
  if (main.rowCount > main.rows.length) help.push(`Repeat with --limit ${Math.min(main.rowCount, limit * 4)} for more rows`);
  if (!flags.filter && dimensions.length) help.push(`Narrow with --filter "${dimensions[0]} contains <text>" or --filter "${metrics[0]} >= 10"`);
  if (REPORTS[where] && where !== "overview") help.push(`Run \`${BIN} compare ${property.slice(11)} --by ${dimensions[0]}\` for the change against the period before`);
  if (help.length) out.help = help;
  return out;
}

// Dimensions whose values belong to one point in time: two periods share none (or only the part-period at the join), so
// every row would show a false drop to zero or rise from it.
const CALENDAR = ["date", "dateHour", "dateHourMinute", "yearWeek", "isoYearIsoWeek", "yearMonth", "year", "isoYear"];
async function compare(ctx, args) {
  const { flags, property } = parse(ctx, args, { ...RANGE, by: "string", metrics: "string", filter: "list", limit: "string" }, "compare");
  const by = flags.by ?? COMPARE.by;
  const metrics = flags.metrics === undefined ? COMPARE.metrics : names(flags.metrics);
  if (!by.trim() || by.includes(",")) throw usage("--by takes one dimension");
  if (CALENDAR.includes(by.trim())) {
    throw usage(`compare cannot go by ${by.trim()}: its values do not repeat from one period to the next, so no row would have a match`, [
      "Use --by nthDay (or nthWeek, nthMonth) to set day 1 against day 1, or dayOfWeekName or hour",
      `Run \`${BIN} report <property> --dimensions ${by.trim()} --metrics ${metrics.join(",") || "sessions"}\` for the trend itself`,
    ]);
  }
  if (!metrics.length) throw usage("--metrics needs at least one metric");
  const base = buildBody({ dimensions: [by], metrics, filters: flags.filter, order: [metrics[0]] });
  if (base.metricFilter) throw usage("compare takes dimension filters only: a metric filter would drop a value from one period and not the other");
  const limit = positiveInt(flags, "limit", DEFAULT_LIMIT);
  const current = range(flags);
  const before = previous(current);
  const [cur, prev] = [current, before].map((r) => ({ ...base, dateRanges: [r] }));
  const [a, b, ta, tb] = await Promise.all([
    runReport(ctx, property, "runReport", cur, PAGE),
    runReport(ctx, property, "runReport", prev, PAGE),
    runTotals(ctx, property, "runReport", cur),
    runTotals(ctx, property, "runReport", prev),
  ]);
  const [now, then] = [a, b].map((r) => ({ found: new Map(r.rows.map((row) => [row[by], row])), cut: r.rowCount > r.rows.length }));
  // Missing from a period read whole means no data; missing from a cut-off one is unknown.
  const value = (p, key, m) => (p.found.has(key) ? p.found.get(key)[m] : p.cut ? null : noData(m));
  const change = (x, y) => (typeof x === "number" && typeof y === "number" ? number(x - y) : null);
  const rows = [...new Set([...now.found.keys(), ...then.found.keys()])].map((key) => {
    const row = { [by]: key };
    for (const m of metrics) {
      const [x, y] = [now, then].map((p) => value(p, key, m));
      row[m] = x;
      row[`${m}_change`] = change(x, y);
    }
    return row;
  });
  const size = (row) => (row[`${metrics[0]}_change`] === null ? -1 : Math.abs(row[`${metrics[0]}_change`])); // unknown changes go last
  rows.sort((p, q) => size(q) - size(p));
  const responses = [a, b, ta, tb].flatMap((r) => r.responses);
  const meta = responses.find((r) => r.metadata)?.metadata ?? {};
  const warnings = warningsFrom(responses);
  for (const [name, r, p] of [["current", a, now], ["previous", b, then]]) {
    if (p.cut) warnings.push(`the ${name} period was cut off at ${r.rows.length} of ${r.rowCount} ${by} values, most ${metrics[0]} first: null means a value was not among the rows read, so its figure and change are unknown, not 0; narrow with --filter`);
  }
  return {
    property,
    current: showRange(current, meta.timeZone),
    previous: showRange(before, meta.timeZone),
    ...(meta.currencyCode ? { currency: meta.currencyCode } : {}),
    ...(warnings.length ? { warnings } : {}),
    totals: metrics.map((m) => ({ metric: m, current: ta.totals[m], previous: tb.totals[m], change: change(ta.totals[m], tb.totals[m]) })),
    count: rows.length > limit ? `${limit} of ${rows.length} ${by} values, largest ${metrics[0]} change first` : rows.length,
    rows: rows.length ? rows.slice(0, limit) : `0 ${by} values with data in either period`,
  };
}

// ---- fields, compatibility, smoke ----------------------------------------------------------------------------------

async function searchFields(ctx, args) {
  const { flags, positional } = parseArgs(args, { type: "string", limit: "string", full: "boolean" }, "fields");
  const property = takeProperty(ctx, positional);
  if (![undefined, "dimension", "metric"].includes(flags.type)) throw usage("--type must be dimension or metric");
  const limit = positiveInt(flags, "limit", DEFAULT_LIMIT);
  const words = positional.join(" ").toLowerCase().split(/\s+/).filter(Boolean);
  const data = await request(ctx, "GET", `${DATA}/${property}/metadata`);
  const all = [...(data.dimensions ?? []).map((f) => ["dimension", f]), ...(data.metrics ?? []).map((f) => ["metric", f])];
  const found = all.filter(([type, f]) => {
    const text = `${f.apiName} ${f.uiName} ${f.category} ${f.description}`.toLowerCase();
    return (!flags.type || flags.type === type) && words.every((w) => text.includes(w));
  });
  // a match in the name beats one in the description
  const inName = ([, f]) => words.every((w) => `${f.apiName} ${f.uiName}`.toLowerCase().includes(w));
  found.sort((a, b) => inName(b) - inName(a));
  if (!found.length) return { property, fields: `0 of ${all.length} fields match`, help: ["Try one shorter word"] };
  const cut = (s = "") => (flags.full || s.length <= 120 ? s : `${s.slice(0, 117)}...`);
  return {
    property,
    count: found.length > limit ? `${limit} of ${found.length}` : found.length,
    fields: found.slice(0, limit).map(([type, f]) => ({ field: f.apiName, type, name: f.uiName, category: f.category, custom: !!f.customDefinition, description: cut(f.description) })),
    help: [...(found.length > limit ? ["Add a word to the search, or --limit"] : []), ...(flags.full ? [] : ["Add --full for whole descriptions"]), `Run \`${BIN} check <property> --dimensions <a,b> --metrics <c>\` to test a combination`],
  };
}

// Google answers 400 when the fields cannot be combined (or one does not exist).
async function compatibility(ctx, property, { dimensions, metrics, dimensionFilter, metricFilter }) {
  try {
    await request(ctx, "POST", `${DATA}/${property}:checkCompatibility`, { dimensions, metrics, dimensionFilter, metricFilter, compatibilityFilter: "COMPATIBLE" });
    return { ok: true };
  } catch (err) {
    if (err.code !== "HTTP_400") throw err;
    return { ok: false, reason: err.message };
  }
}

async function check(ctx, args) {
  const { flags, property } = parse(ctx, args, { dimensions: "string", metrics: "string", filter: "list" }, "check");
  const [dimensions, metrics] = [names(flags.dimensions), names(flags.metrics)];
  if (!dimensions.length && !metrics.length) throw usage("pass --dimensions, --metrics or both", [`e.g. \`${BIN} check <property> --dimensions pagePath --metrics sessions\``]);
  const result = await compatibility(ctx, property, buildBody({ dimensions, metrics, filters: flags.filter, order: [] }));
  if (!result.ok) return { property, compatible: false, reason: result.reason, help: ["Remove a field and check again", `Run \`${BIN} fields <property> <text>\` if a name is unknown`] };
  return { property, compatible: true };
}

async function smoke(ctx, args) {
  const { property } = parse(ctx, args, {}, "smoke");
  const rows = [];
  for (const [name, def] of Object.entries(REPORTS)) {
    const body = buildBody({ ...def, filters: def.filter ? [def.filter] : [], order: [] });
    const { ok, reason } = await compatibility(ctx, property, body);
    rows.push({ report: name, result: ok ? "pass" : "fail", reason: reason ?? "" });
  }
  const failed = rows.filter((r) => r.result === "fail").length;
  if (failed) process.exitCode = 1;
  return { property, passed: `${rows.length - failed} of ${rows.length}`, reports: rows };
}

// ---- property settings (Admin API) ---------------------------------------------------------------------------------

const lastPart = (name = "") => name.split("/").pop();

async function listProperties(ctx) {
  const accounts = await adminList(ctx, "accountSummaries", "accountSummaries");
  return accounts.flatMap((a) =>
    (a.propertySummaries ?? []).map((p) => ({ property: lastPart(p.property), name: p.displayName, account: a.displayName, account_id: lastPart(a.account), type: (p.propertyType ?? "").replace("PROPERTY_TYPE_", "").toLowerCase() })),
  );
}

async function properties(ctx, args) {
  const { positional } = parseArgs(args, {}, "properties");
  if (positional.length) throw usage(`unexpected argument: ${positional.join(" ")}`, [`Run \`${BIN} properties\``]);
  const list = await listProperties(ctx);
  if (!list.length) return { properties: "0 properties for this account", help: ["Add the account as a Viewer in Google Analytics (Admin, Property access management), or check which account is signed in"] };
  return { count: list.length, properties: list, help: [`Run \`${BIN} overview <property>\``] };
}

const SETTINGS = {
  streams: {
    description: "Data streams (web, Android, iOS) with their measurement or Firebase app id",
    lists: {
      streams: ["dataStreams", (s) => ({ stream: lastPart(s.name), name: s.displayName, type: s.type, id: s.webStreamData?.measurementId ?? (s.androidAppStreamData ?? s.iosAppStreamData)?.firebaseAppId ?? "", source: s.webStreamData?.defaultUri ?? s.androidAppStreamData?.packageName ?? s.iosAppStreamData?.bundleId ?? "" })],
    },
  },
  "key-event-settings": {
    description: "Which events are marked as key events, and how each is counted",
    lists: {
      key_events: ["keyEvents", (k) => ({ event: k.eventName, counting: k.countingMethod, custom: !!k.custom, default_value: k.defaultValue ? `${k.defaultValue.numericValue ?? 0} ${k.defaultValue.currencyCode ?? ""}`.trim() : "", created: k.createTime })],
    },
  },
  "custom-definitions": {
    description: "Custom dimensions and metrics, with the field name each has in reports",
    lists: {
      dimensions: ["customDimensions", (d) => ({ field: `${{ USER: "customUser", ITEM: "customItem" }[d.scope] ?? "customEvent"}:${d.parameterName}`, name: d.displayName, scope: d.scope })],
      metrics: ["customMetrics", (m) => ({ field: `customEvent:${m.parameterName}`, name: m.displayName, scope: m.scope, unit: m.measurementUnit })],
    },
  },
  "ads-links": {
    description: "Google Ads accounts linked to the property",
    lists: {
      ads_links: ["googleAdsLinks", (l) => ({ customer_id: l.customerId, manager: !!l.canManageClients, ads_personalization: !!l.adsPersonalizationEnabled, created: l.createTime })],
    },
  },
};

async function settings(ctx, where, args) {
  const { property } = parse(ctx, args, {}, where);
  const out = { property };
  for (const [label, [collection, shape]] of Object.entries(SETTINGS[where].lists)) {
    const list = await adminList(ctx, `${property}/${collection}`, collection);
    out[label] = list.length ? list.map(shape) : `0 ${label.replace("_", " ")} on this property`;
  }
  return out;
}

// ---- auth commands -------------------------------------------------------------------------------------------------

async function login(env, flags) {
  const saved = savedConfig(env);
  const clientId = flags["client-id"] || env.GA4_CLIENT_ID || saved.client_id;
  const clientSecret = flags["client-secret"] || env.GA4_CLIENT_SECRET || saved.client_secret;
  if (!clientId || !clientSecret) {
    throw new AxiError("--client-id and --client-secret (or GA4_CLIENT_ID and GA4_CLIENT_SECRET) are required", "VALIDATION_ERROR", [
      "Create them: Google Cloud Console → APIs & Services → Credentials → OAuth client ID → Desktop app; enable the Google Analytics Data API and Admin API in the same project",
    ]);
  }
  const { OAuth2Client } = await import("google-auth-library");
  const scope = [SCOPE];
  // Two-step sign-in for machines without a browser: --manual prints the link; after signing in elsewhere the
  // browser fails to load 127.0.0.1 (expected), and --code takes the URL from its address bar.
  if (flags.manual || flags.code) {
    const client = new OAuth2Client(clientId, clientSecret, MANUAL_REDIRECT);
    if (flags.manual) {
      // nothing is saved before step 2, so it needs the client again unless it finds the same one without the flags
      const repeat = clientId !== (env.GA4_CLIENT_ID || saved.client_id) || clientSecret !== (env.GA4_CLIENT_SECRET || saved.client_secret);
      return {
        step: "1 of 2: open this link on any device and sign in",
        url: client.generateAuthUrl({ access_type: "offline", prompt: "consent", scope }),
        help: [`The browser then fails to open 127.0.0.1: that is expected. Copy the URL from its address bar and run \`${BIN} auth login${repeat ? " --client-id <id> --client-secret <secret>" : ""} --code "<that url>"\``, ...(repeat ? ["Repeat both client flags with the values used here (nothing is saved yet), unless GA4_CLIENT_ID and GA4_CLIENT_SECRET are set to them"] : [])],
      };
    }
    const code = /^https?:/.test(flags.code) ? new URL(flags.code).searchParams.get("code") : flags.code;
    if (!code) throw new AxiError("no code found in --code", "VALIDATION_ERROR", ["Paste the whole URL from the address bar after signing in"]);
    return saveLogin(env, clientId, clientSecret, (await client.getToken(code)).tokens);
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
  return saveLogin(env, clientId, clientSecret, (await client.getToken(code)).tokens);
}

function saveLogin(env, clientId, clientSecret, tokens) {
  if (!tokens.refresh_token) throw new AxiError("Google returned no refresh token", "AUTH_ERROR", ["Remove the app's access at https://myaccount.google.com/permissions and log in again"]);
  const file = CONFIG_PATH(env);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, JSON.stringify({ type: "authorized_user", client_id: clientId, client_secret: clientSecret, refresh_token: tokens.refresh_token, scopes: [SCOPE] }, null, 2), { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {}
  return { login: "saved", file, scope: "read-only", help: [`Run \`${BIN}\` to see your properties`] };
}

async function auth(ctx, args) {
  const [sub, ...rest] = args;
  if (sub === "login") {
    const { flags } = parseArgs(rest, { "client-id": "string", "client-secret": "string", manual: "boolean", code: "string" }, "auth login");
    return login(ctx.env, flags);
  }
  if (!sub || sub === "status") {
    const src = authSource(ctx.env);
    return { auth: `${src.kind}${src.file ? ` (${src.file})` : ""}`, default_property: ctx.env.GA4_PROPERTY ?? "none (set GA4_PROPERTY to leave the property argument out)" };
  }
  throw new AxiError(`unknown auth command \`${sub}\``, "VALIDATION_ERROR", [`Run \`${BIN} auth status\` or \`${BIN} auth --help\``]);
}

// ---- help, home, main ----------------------------------------------------------------------------------------------

const PROPERTY_HELP = "numeric property id or properties/<id>; may be left out when GA4_PROPERTY is set";
const RANGE_HELP = {
  "--start / --end": `YYYY-MM-DD, today, yesterday or NdaysAgo, in the property's time zone (default: the ${DEFAULT_DAYS} days ending yesterday)`,
  "--days": `length of the range when --start is left out (default ${DEFAULT_DAYS})`,
};
const FILTER_HELP = {
  "--filter": `repeatable, all must match: "<dimension> ${[...Object.keys(STRING_OPS), "in"].join("|")} <text>" (case ignored) or "<metric> ${Object.keys(NUMBER_OPS).join("|")} <number>"; ! in front of the operator negates it`,
};
const ORDER_HELP = { "--order-by": `"<field> [asc|desc]", repeatable; a field of the report (metrics default to desc, dimensions to asc)` };
const LIMIT_HELP = (n = DEFAULT_LIMIT) => ({ "--limit": `rows (default ${n}); large limits are fetched in pages` });

const OTHER_HELP = {
  report: {
    description: "Any dimensions and metrics",
    usage: `${BIN} report <property> --metrics <a,b> [--dimensions <c,d>] [--flag value]…`,
    flags: { "--metrics": "comma list, required", "--dimensions": "comma list", ...RANGE_HELP, ...FILTER_HELP, ...ORDER_HELP, ...LIMIT_HELP() },
    examples: [`${BIN} report 123456789 --dimensions date,deviceCategory --metrics sessions,keyEvents --order-by date`, `${BIN} report 123456789 --dimensions pagePath --metrics screenPageViews --filter "pagePath begins /blog/" --filter "screenPageViews >= 100"`],
  },
  realtime: {
    description: "The last 30 minutes. Fewer fields work here than in other reports: appVersion, audienceId, audienceName, city, country, deviceCategory, eventName, minutesAgo, platform, streamId, streamName, unifiedScreenName; metrics activeUsers, eventCount, keyEvents, screenPageViews",
    usage: `${BIN} realtime <property> [--flag value]…`,
    flags: { "--dimensions": `comma list (default ${REALTIME.dimensions})`, "--metrics": `comma list (default ${REALTIME.metrics})`, ...FILTER_HELP, ...ORDER_HELP, "--limit": `rows (default ${DEFAULT_LIMIT}, at most ${PAGE})` },
    examples: [`${BIN} realtime 123456789`, `${BIN} realtime 123456789 --dimensions country --metrics activeUsers`],
  },
  compare: {
    description: "A period against the one of equal length before it, by one dimension: biggest change of the first metric first",
    usage: `${BIN} compare <property> [--by <dimension>] [--metrics <a,b>] [--flag value]…`,
    flags: { "--by": `one dimension (default ${COMPARE.by}); not ${CALENDAR.join(", ")}, whose values do not repeat between periods`, "--metrics": `comma list (default ${COMPARE.metrics})`, ...RANGE_HELP, "--filter": `dimension filters only, as in \`${BIN} report\``, "--limit": `rows (default ${DEFAULT_LIMIT})` },
    examples: [`${BIN} compare 123456789 --days 7`, `${BIN} compare 123456789 --by landingPagePlusQueryString --metrics sessions,keyEvents`],
  },
  fields: {
    description: "Search the dimensions and metrics a property can report on, its custom ones included (property 0: the ones every property has)",
    usage: `${BIN} fields <property> [words…] [--type dimension|metric] [--limit n] [--full]`,
    flags: { "--type": "dimension|metric", "--limit": `rows (default ${DEFAULT_LIMIT})`, "--full": "whole descriptions" },
    examples: [`${BIN} fields 123456789 landing page`, `${BIN} fields 0 revenue --type metric`],
  },
  check: {
    description: "Whether dimensions and metrics can be combined in one report (not for realtime)",
    usage: `${BIN} check <property> [--dimensions <a,b>] [--metrics <c,d>] [--filter "…"]`,
    flags: { "--dimensions": "comma list", "--metrics": "comma list", ...FILTER_HELP },
    examples: [`${BIN} check 123456789 --dimensions pagePath --metrics sessions,itemRevenue`],
  },
  smoke: { description: "Check every ready-made report against the property (compatibility only, no data read); exits 1 if one fails", usage: `${BIN} smoke <property>`, examples: [`${BIN} smoke 123456789`] },
  properties: { description: "Properties the account can see, with their account", usage: `${BIN} properties`, examples: [`${BIN} properties`] },
  auth: {
    description: "Browser OAuth with a Desktop-app client (or GA4_CLIENT_ID/GA4_CLIENT_SECRET), read-only scope. No browser here: --manual prints a link to open anywhere, then --code takes the URL you land on; repeat the two client flags with it unless the variables are set",
    usage: `${BIN} auth login [--client-id <id> --client-secret <secret>] [--manual | --code <url>]  |  ${BIN} auth status`,
    examples: [`${BIN} auth status`, `${BIN} auth login --manual`],
  },
};

function helpFor(name) {
  if (REPORTS[name]) {
    const r = REPORTS[name];
    return {
      command: name,
      description: r.description,
      usage: `${BIN} ${name} <property> [--flag value]…`,
      property: PROPERTY_HELP,
      fields: [...r.dimensions, ...r.metrics].join(", "),
      flags: { ...RANGE_HELP, ...FILTER_HELP, ...ORDER_HELP, ...LIMIT_HELP(r.limit) },
      examples: [`${BIN} ${name} 123456789`, `${BIN} ${name} 123456789 --days 90 --filter "country equals France"`],
    };
  }
  if (SETTINGS[name]) return { command: name, description: SETTINGS[name].description, usage: `${BIN} ${name} <property>`, property: PROPERTY_HELP, examples: [`${BIN} ${name} 123456789`] };
  return { command: name, ...OTHER_HELP[name], ...(["auth", "properties"].includes(name) ? {} : { property: PROPERTY_HELP }) };
}

async function home(ctx) {
  const src = authSource(ctx.env);
  const out = { auth: `${src.kind}${src.file ? ` (${src.file})` : ""}` };
  try {
    const list = await listProperties(ctx);
    out.properties = list.length ? list : "0 properties for this account";
  } catch (err) {
    out.properties = err.message;
    out.fix = err.suggestions;
  }
  out.reports = [...Object.keys(REPORTS), "compare", "report", "realtime"].join(", ");
  out.help = [`Run \`${BIN} overview <property>\` or \`${BIN} compare <property>\``, `Run \`${BIN} fields <property> <text>\` to find a dimension or metric`, `Run \`${BIN} <command> --help\` for flags`];
  return out;
}

const TOP_HELP = `usage: ${BIN} <command> <property> [args] [--flag value]…      <property>: 123456789 or properties/123456789
       ${BIN}                       home: auth and properties
reports:  ${Object.keys(REPORTS).join(", ")}
          compare (against the period before), report (any dimensions and metrics), realtime
fields:   fields (search), check (can these be combined?), smoke (check every ready-made report)
settings: properties, ${Object.keys(SETTINGS).join(", ")}
other:    auth login|status
Read-only: no command changes anything in Google Analytics.
auth (first match): GA4_SERVICE_ACCOUNT_KEY, GA4_OAUTH_TOKEN, ~/.config/ga4-axi/credentials.json (auth login), Application Default Credentials
env: GA4_PROPERTY (default property), GA4_CLIENT_ID / GA4_CLIENT_SECRET (OAuth client for auth login)
`;

export async function main({ argv = process.argv.slice(2), env = process.env, fetchImpl = globalThis.fetch, getAuthHeaders = googleHeaders, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), stdout } = {}) {
  const ctx = { env, fetchImpl, getAuthHeaders, sleep };
  const run = { auth, properties, compare, check, smoke, fields: searchFields };
  for (const [name, def] of Object.entries(REPORTS)) run[name] = (c, a) => report(c, name, a, def);
  run.report = (c, a) => report(c, "report", a, { description: "Custom report" });
  run.realtime = (c, a) => report(c, "realtime", a, { description: "Realtime", ...REALTIME });
  for (const name of Object.keys(SETTINGS)) run[name] = (c, a) => settings(c, name, a);
  const commands = Object.fromEntries(Object.entries(run).map(([name, fn]) => [name, (args) => (args.includes("--help") ? helpFor(name) : fn(ctx, args))]));
  // Shadows axi-sdk-js's own update, which installs whatever npm has under this name; this CLI is not published there.
  commands.update = () => ({ update: "from the repository, not npm", steps: ["In your clone of martech-ai-skills-and-tools: `git pull`", `Then in CLI/${BIN}: \`npm install\``] });
  await runAxiCli({
    description: "Google Analytics 4 for agents: traffic, pages, events and key events, period comparison, custom reports, realtime, property settings; read-only",
    version: VERSION,
    argv,
    stdout,
    topLevelHelp: TOP_HELP,
    home: () => home(ctx),
    commands,
  });
}
