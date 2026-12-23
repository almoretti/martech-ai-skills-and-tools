// Runs the CLI in-process against a mocked Google Analytics API and token: no credentials or network needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UserRefreshClient } from "google-auth-library";
import { googleHeaders, main } from "../src/cli.js";

const REPORTS = ["overview", "channels", "source-medium", "campaigns", "landing-pages", "pages", "events", "key-events", "devices", "countries"];
const COMMANDS = [...REPORTS, "compare", "report", "realtime", "fields", "check", "smoke", "properties", "streams", "key-event-settings", "custom-definitions", "ads-links", "auth"];

// route(url, body) -> response body; status may be a number or a function of (url, body, call number)
async function run(argv, { route = () => ({}), status = 200, env = {}, headers = {}, getAuthHeaders = async () => ({ authorization: "Bearer tok" }) } = {}) {
  let out = "";
  const calls = [];
  const waits = [];
  const fetchImpl = async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url: String(url), method: init.method, headers: init.headers, body });
    const s = typeof status === "function" ? status(String(url), body, calls.length) : status;
    return { ok: s < 400, status: s, headers: new Map(Object.entries(headers)), text: async () => JSON.stringify(s < 400 ? route(String(url), body) : { error: { message: "nope" } }) };
  };
  process.exitCode = 0;
  await main({ argv, env, fetchImpl, getAuthHeaders, sleep: async (ms) => void waits.push(ms / 1000), stdout: { write: (s) => (out += s) } });
  const code = process.exitCode;
  process.exitCode = 0;
  return { out, code, calls, waits };
}
const isTotals = (b) => b?.dimensions?.length === 0;
const row = (dims, metrics) => ({ dimensionValues: dims.map((value) => ({ value })), metricValues: metrics.map((m) => ({ value: String(m) })) });
const rows = (...list) => ({ rows: list, rowCount: list.length });

test("a ready report sends the default range in the property's time zone and shapes rows, totals and currency", async () => {
  const r = await run(["channels", "123"], {
    route: (url, b) => ({ ...(isTotals(b) ? rows(row([], [30, 25, 0.51234, 2, 9.5])) : rows(row(["Direct"], [20, 18, 0.5, 1, 9.5]), row(["Email"], [10, 9, 0.6, 1, 0]))), metadata: { timeZone: "Europe/London", currencyCode: "GBP" } }),
  });
  assert.equal(r.code, 0);
  assert.equal(r.calls.length, 2);
  const q = r.calls.find((c) => !isTotals(c.body));
  assert.equal(q.url, "https://analyticsdata.googleapis.com/v1beta/properties/123:runReport");
  assert.deepEqual(q.body.dateRanges, [{ startDate: "28daysAgo", endDate: "yesterday" }]);
  assert.deepEqual(q.body.orderBys, [{ metric: { metricName: "sessions" }, desc: true }]);
  assert.equal(q.body.limit, "50");
  assert.match(r.out, /range: \d{4}-\d\d-\d\d to \d{4}-\d\d-\d\d \(Europe\/London\)/);
  assert.match(r.out, /currency: GBP/);
  assert.match(r.out, /engagementRate: 0.5123/);
  assert.match(r.out, /Direct,20,18,0.5,1,9.5/);
});

test("the property may be properties/<id> or GA4_PROPERTY; anything else is a usage error before any request", async () => {
  for (const [argv, env] of [[["pages", "properties/42"], {}], [["pages"], { GA4_PROPERTY: "42" }], [["pages"], { GA4_PROPERTY: "properties/42" }]]) {
    const r = await run(argv, { env });
    assert.match(r.calls[0].url, /\/properties\/42:runReport$/);
  }
  for (const [argv, env] of [[["pages"], {}], [["pages", "G-ABC123"], {}], [["pages", "G-ABC123"], { GA4_PROPERTY: "42" }], [["pages"], { GA4_PROPERTY: "42/../7" }]]) {
    const r = await run(argv, { env });
    assert.equal(r.code, 2, argv.join(" "));
    assert.equal(r.calls.length, 0);
  }
});

test("dates: --days, --end alone, ISO and relative ranges; bad ones exit 2 without a request", async () => {
  const sent = async (...flags) => (await run(["pages", "1", ...flags])).calls[0].body.dateRanges[0];
  assert.deepEqual(await sent("--days", "7"), { startDate: "7daysAgo", endDate: "yesterday" });
  assert.deepEqual(await sent("--days", "1", "--end", "today"), { startDate: "0daysAgo", endDate: "today" });
  assert.deepEqual(await sent("--days", "7", "--end", "2026-03-07"), { startDate: "2026-03-01", endDate: "2026-03-07" });
  for (const bad of [["--start", "2026/01/01"], ["--start", "2026-02-31"], ["--start", "2026-03-02", "--end", "2026-03-01"], ["--start", "today"], ["--days", "0"], ["--start", "2026-01-01", "--days", "3"], ["--bogus", "1"]]) {
    const r = await run(["pages", "1", ...bad]);
    assert.equal(r.code, 2, bad.join(" "));
    assert.equal(r.calls.length, 0);
  }
});

test("report: dimension and metric filters and order reach the body; the totals request drops the metric filter", async () => {
  const r = await run(["report", "1", "--dimensions", "country,deviceCategory", "--metrics", "sessions,engagementRate", "--filter", "country !equals France", "--filter", "deviceCategory in mobile,tablet", "--filter", "sessions >= 100", "--filter", "engagementRate !< 0.5", "--order-by", "country", "--order-by", "sessions asc"], { route: () => rows(row(["Spain", "mobile"], [100, 0.5])) });
  const main = r.calls.find((c) => !isTotals(c.body)).body;
  assert.deepEqual(main.dimensionFilter.andGroup.expressions, [
    { notExpression: { filter: { fieldName: "country", stringFilter: { matchType: "EXACT", value: "France" } } } },
    { filter: { fieldName: "deviceCategory", inListFilter: { values: ["mobile", "tablet"] } } },
  ]);
  assert.deepEqual(main.metricFilter.andGroup.expressions, [
    { filter: { fieldName: "sessions", numericFilter: { operation: "GREATER_THAN_OR_EQUAL", value: { int64Value: "100" } } } },
    { notExpression: { filter: { fieldName: "engagementRate", numericFilter: { operation: "LESS_THAN", value: { doubleValue: 0.5 } } } } },
  ]);
  assert.deepEqual(main.orderBys, [{ dimension: { dimensionName: "country" }, desc: false }, { metric: { metricName: "sessions" }, desc: false }]);
  const totals = r.calls.find((c) => isTotals(c.body)).body;
  assert.equal(totals.metricFilter, undefined);
  assert.deepEqual(totals.dimensionFilter, main.dimensionFilter);
  assert.match(r.out, /totals_note/);
});

test("bad filters, orders and missing metrics are usage errors before any request", async () => {
  const base = ["report", "1", "--dimensions", "country", "--metrics", "sessions"];
  for (const argv of [[...base, "--filter", "country is France"], [...base, "--filter", "sessions > many"], [...base, "--filter", "keyEvents > 1"], [...base, "--order-by", "city"], [...base, "--order-by", "sessions down"], ["report", "1", "--dimensions", "country"], [...base, "--limit", "0"], [...base, "stray"], ["check", "1"], ["realtime", "1", "--days", "7"]]) {
    const r = await run(argv);
    assert.equal(r.code, 2, argv.join(" "));
    assert.equal(r.calls.length, 0);
  }
});

test("rows past the API's 250,000 cap are paged with offset, and short pages do not end the report early", async () => {
  const total = 250003;
  const r = await run(["report", "1", "--dimensions", "pagePath", "--metrics", "sessions", "--limit", "300000"], {
    route: (url, b) => {
      if (isTotals(b)) return rows(row([], [1]));
      const offset = Number(b.offset ?? 0);
      return { rowCount: total, rows: Array.from({ length: Math.min(200000, total - offset) }, () => row(["/"], [1])) };
    },
  });
  const pages = r.calls.filter((c) => !isTotals(c.body)).map((c) => c.body);
  assert.deepEqual(pages.map((p) => [p.offset, p.limit]), [[undefined, "250000"], ["200000", "100000"]]);
  assert.deepEqual(pages[0].orderBys.at(-1), { dimension: { dimensionName: "pagePath" } });
  assert.match(r.out, /count: 250003/);
});

test("a cut report says how many rows there are", async () => {
  const r = await run(["pages", "1", "--limit", "1"], { route: (url, b) => ({ rowCount: isTotals(b) ? 1 : 90, rows: [row(isTotals(b) ? [] : ["/"], [1, 1, 1, 1])] }) });
  assert.match(r.out, /count: 1 of 90/);
  assert.match(r.out, /--limit 4/);
});

test("sampling, thresholding and (other) data loss are shown as warnings, also for compare; clean data shows none", async () => {
  const metadata = { samplingMetadatas: [{ samplesReadCount: "250", samplingSpaceSize: "1000" }], subjectToThresholding: true, dataLossFromOtherRow: true };
  for (const argv of [["pages", "1"], ["compare", "1"]]) {
    const r = await run(argv, { route: () => ({ metadata }) });
    assert.match(r.out, /warnings\[3\]/);
    assert.match(r.out, /250 of 1000 events \(25%\)/);
    assert.match(r.out, /thresholding/);
    assert.match(r.out, /\(other\)/);
  }
  assert.doesNotMatch((await run(["pages", "1"], { route: () => ({ metadata: {} }) })).out, /warnings/);
});

test("restricted metrics and truncated data are named in the warnings", async () => {
  const metadata = {
    schemaRestrictionResponse: { activeMetricRestrictions: [{ metricName: "totalRevenue", restrictedMetricTypes: ["REVENUE_DATA"] }, { metricName: "advertiserAdCost", restrictedMetricTypes: ["COST_DATA"] }] },
    dataTruncationReasons: [
      { dataTruncationType: "DATA_TRUNCATION_TYPE_PROPERTY", dataTruncationMessage: "Past retention.", dataTruncationDate: "2026-01-05" },
      { dataTruncationType: "DATA_TRUNCATION_TYPE_DATE_RANGE", dataTruncationDateRanges: [{ startDate: "2025-12-01", endDate: "2025-12-31" }] },
    ],
  };
  for (const argv of [["channels", "1"], ["compare", "1"]]) {
    const { out } = await run(argv, { route: () => ({ metadata }) });
    assert.match(out, /warnings\[3\]/);
    assert.match(out, /restricted: .*totalRevenue \(REVENUE_DATA\), advertiserAdCost \(COST_DATA\)/);
    assert.match(out, /truncated: PROPERTY; Past retention\.; data before 2026-01-05 is cut off/);
    assert.match(out, /truncated: DATE_RANGE; cut off: 2025-12-01 to 2025-12-31/);
  }
});

test("an empty report says so, with Google's reason", async () => {
  const r = await run(["key-events", "1"], { route: () => ({ metadata: { emptyReason: "no data" } }) });
  assert.equal(r.code, 0);
  assert.match(r.out, /0 rows for properties\/1 in this range \(no data\)/);
  assert.deepEqual(r.calls[0].body.dimensionFilter.andGroup.expressions[0].filter, { fieldName: "isKeyEvent", stringFilter: { matchType: "EXACT", value: "true" } });
});

test("compare joins two equal periods, ranks by change, and leaves an unknown rate empty", async () => {
  const r = await run(["compare", "1", "--start", "2026-03-01", "--end", "2026-03-07", "--metrics", "sessions,engagementRate"], {
    route: (url, b) => {
      const now = b.dateRanges[0].startDate === "2026-03-01";
      if (isTotals(b)) return rows(row([], now ? [50, 0.5] : [40, 0.4]));
      return now ? rows(row(["up"], [30, 0.6]), row(["new"], [5, 0.2])) : rows(row(["up"], [10, 0.5]), row(["gone"], [12, 0.9]));
    },
  });
  assert.ok(r.calls.some((c) => c.body.dateRanges[0].startDate === "2026-02-22" && c.body.dateRanges[0].endDate === "2026-02-28"));
  assert.match(r.out, /sessions,50,40,10/);
  assert.match(r.out, /up,30,20,0.6,0.1\n\s+gone,0,-12,null,null\n\s+new,5,5,0.2,null/);
});

test("compare totals: a period without data has 0 of a count and an unknown rate", async () => {
  const r = await run(["compare", "1", "--days", "7", "--metrics", "sessions,engagementRate"], {
    route: (url, b) => (b.dateRanges[0].startDate === "7daysAgo" ? rows(row(isTotals(b) ? [] : ["Direct"], [50, 0.5])) : {}),
  });
  assert.match(r.out, /sessions,50,0,50\n\s+engagementRate,0.5,null,null/);
});

test("compare: a value missing from a cut-off period is unknown, not 0, and ranks after every known change", async () => {
  const PAGE = 250000;
  // the period before has one row more than is read; this period is read whole
  const cut = { rows: Array.from({ length: PAGE }, (_, i) => row([i ? `old${i}` : "both"], [9, 1])), rowCount: PAGE + 1 };
  const compare = (now, then, ...flags) =>
    run(["compare", "1", "--days", "7", "--metrics", "sessions,keyEvents", ...flags], {
      route: (url, b) => (isTotals(b) ? rows(row([], [1, 1])) : b.dateRanges[0].startDate === "7daysAgo" ? now : then),
    });
  const whole = rows(row(["new"], [5000, 7]), row(["both"], [10, 1]));

  const before = await compare(whole, cut, "--limit", "300000");
  assert.match(before.out, /\n\s+old1,0,-9,0,-1\n/); // this period was read whole, so 0 is right
  assert.match(before.out, /\n\s+both,10,1,1,0\n\s+new,5000,null,7,null\s*$/);
  assert.match(before.out, /the previous period was cut off at 250000 of 250001 .*null means/);

  const current = await compare(cut, whole, "--limit", "2");
  assert.match(current.out, /\n\s+old1,9,9,1,1\n/); // the period before was read whole
  assert.doesNotMatch(current.out, /new,/);
  assert.match(current.out, /the current period was cut off at 250000 of 250001/);
});

test("compare refuses calendar dimensions before any request, and takes the ones that recur", async () => {
  for (const by of ["date", "dateHour", "dateHourMinute", "yearWeek", "isoYearIsoWeek", "yearMonth", "year", "isoYear"]) {
    const r = await run(["compare", "1", "--by", by]);
    assert.equal(r.code, 2, by);
    assert.equal(r.calls.length, 0);
    assert.match(r.out, /nthDay/);
  }
  for (const by of ["nthDay", "dayOfWeekName", "hour"]) assert.equal((await run(["compare", "1", "--by", by])).code, 0, by);
});

test("compare: relative ranges move back by their own length; mixed dates and metric filters are refused", async () => {
  const r = await run(["compare", "1", "--days", "7"]);
  assert.deepEqual([...new Set(r.calls.map((c) => `${c.body.dateRanges[0].startDate} ${c.body.dateRanges[0].endDate}`))], ["7daysAgo yesterday", "14daysAgo 8daysAgo"]);
  for (const flags of [["--start", "2026-03-01"], ["--filter", "sessions > 5"], ["--by", "country,city"]]) {
    const bad = await run(["compare", "1", ...flags]);
    assert.equal(bad.code, 2);
    assert.equal(bad.calls.length, 0);
  }
});

test("realtime uses its own method, with no dates and no offset", async () => {
  const r = await run(["realtime", "1", "--dimensions", "country", "--metrics", "activeUsers"], { route: (url, b) => (isTotals(b) ? rows(row([], [3])) : { rowCount: 90, rows: [row(["France"], [3])] }) });
  assert.equal(r.calls.length, 2);
  for (const c of r.calls) {
    assert.match(c.url, /properties\/1:runRealtimeReport$/);
    assert.equal(c.body.dateRanges ?? c.body.offset, undefined);
  }
  assert.match(r.out, /last 30 minutes/);
  assert.match(r.out, /France,3/);
});

test("fields searches names and descriptions, name matches first", async () => {
  const route = () => ({
    dimensions: [{ apiName: "pagePath", uiName: "Page path", category: "Page / Screen", description: "x".repeat(200) }, { apiName: "landingPage", uiName: "Landing page", category: "Page / Screen", description: "First page" }],
    metrics: [{ apiName: "bounceRate", uiName: "Bounce rate", category: "Session", description: "not about a landing" }],
  });
  const r = await run(["fields", "0", "landing"], { route });
  assert.match(r.calls[0].url, /v1beta\/properties\/0\/metadata$/);
  assert.ok(r.out.indexOf("landingPage") < r.out.indexOf("bounceRate"));
  assert.doesNotMatch(r.out, /pagePath/);
  assert.match((await run(["fields", "Page", "path"], { route, env: { GA4_PROPERTY: "1" } })).out, /x{117}\.\.\./);
  assert.match((await run(["fields", "1", "landing", "--type", "metric"], { route })).out, /count: 1\n/);
});

test("check: a 400 means incompatible, a 200 compatible, other errors stay errors", async () => {
  const argv = ["check", "1", "--dimensions", "pagePath", "--metrics", "sessions"];
  const ok = await run(argv, { route: () => ({ dimensionCompatibilities: [{ dimensionMetadata: { apiName: "country" } }] }) });
  assert.match(ok.out, /compatible: true/);
  assert.doesNotMatch(ok.out, /can_add|country/);
  const no = await run(argv, { status: 400 });
  assert.equal(no.code, 0);
  assert.match(no.out, /compatible: false/);
  assert.match(no.out, /nope/);
  assert.equal((await run(argv, { status: 403 })).code, 1);
});

test("smoke checks each ready report, prints pass or fail, and exits 1 on a failure", async () => {
  const good = await run(["smoke", "1"]);
  assert.equal(good.code, 0);
  assert.equal(good.calls.length, REPORTS.length);
  assert.ok(good.calls.every((c) => c.url.endsWith("/properties/1:checkCompatibility")));
  for (const name of REPORTS) assert.match(good.out, new RegExp(`\\n  ${name},pass`));
  const bad = await run(["smoke", "1"], { status: (url, b) => (b.dimensions[0].name === "pagePath" ? 400 : 200) });
  assert.equal(bad.code, 1);
  assert.match(bad.out, /passed: 9 of 10/);
  assert.match(bad.out, /pages,fail,.*nope/);
});

test("properties pages through the account summaries", async () => {
  const r = await run(["properties"], {
    route: (url) => {
      const second = url.includes("pageToken=n%2F2");
      return { accountSummaries: [{ account: "accounts/9", displayName: "Acme", propertySummaries: [{ property: `properties/${second ? 2 : 1}`, displayName: "Site", propertyType: "PROPERTY_TYPE_ORDINARY" }] }], ...(second ? {} : { nextPageToken: "n/2" }) };
    },
  });
  assert.equal(r.calls.length, 2);
  assert.match(r.out, /count: 2/);
  assert.match(r.out, /"?1"?,Site,Acme,"?9"?,ordinary/);
});

test("settings commands read their Admin lists", async () => {
  const s = await run(["streams", "1"], { route: () => ({ dataStreams: [{ name: "properties/1/dataStreams/5", displayName: "Web", type: "WEB_DATA_STREAM", webStreamData: { measurementId: "G-ABC", defaultUri: "https://example.com" } }] }) });
  assert.match(s.calls[0].url, /^https:\/\/analyticsadmin\.googleapis\.com\/v1beta\/properties\/1\/dataStreams\?pageSize=200$/);
  assert.match(s.out, /G-ABC/);
  const d = await run(["custom-definitions", "1"], { route: (url) => (url.includes("customDimensions") ? { customDimensions: [{ parameterName: "plan", scope: "USER", displayName: "Plan" }] } : {}) });
  assert.match(d.out, /customUser:plan/);
  assert.match(d.out, /0 metrics on this property/);
  const a = await run(["ads-links", "1"], { route: () => ({ googleAdsLinks: [{ customerId: "777", creatorEmailAddress: "someone@example.com" }] }) });
  assert.match(a.out, /777/);
  assert.doesNotMatch(a.out, /someone@/);
  assert.match((await run(["key-event-settings", "1"], { route: () => ({ keyEvents: [{ eventName: "purchase", countingMethod: "ONCE_PER_EVENT" }] }) })).out, /purchase,ONCE_PER_EVENT/);
});

test("429 and 5xx are retried, waiting at most a minute; other errors keep Google's message and suggest the fix", async () => {
  for (const code of [429, 500, 503]) {
    const r = await run(["ads-links", "1"], { status: (u, b, n) => (n < 3 ? code : 200) });
    assert.equal(r.code, 0);
    assert.deepEqual(r.waits, [1, 2]);
  }
  const long = await run(["ads-links", "1"], { status: 429, headers: { "retry-after": "3600" } });
  assert.equal(long.code, 1);
  assert.deepEqual(long.waits, [60, 60, 60, 60]);
  const denied = await run(["overview", "1"], { status: 403 });
  assert.equal(denied.code, 1);
  assert.equal(denied.waits.length, 0);
  assert.match(denied.out, /Google Analytics API 403: nope/);
  assert.match(denied.out, /ga4-axi properties/);
});

test("a network failure is retried, then reported", async () => {
  const failing = (times) => (u, b, n) => {
    if (n <= times) throw new TypeError("fetch failed");
    return 200;
  };
  const back = await run(["ads-links", "1"], { status: failing(2) });
  assert.equal(back.code, 0);
  assert.equal(back.calls.length, 3);
  assert.deepEqual(back.waits, [1, 2]);
  const down = await run(["ads-links", "1"], { status: failing(Infinity) });
  assert.equal(down.code, 1);
  assert.equal(down.calls.length, 4);
  assert.deepEqual(down.waits, [1, 2, 4]);
  assert.match(down.out, /could not reach the Google Analytics API: fetch failed/);
});

test("the quota project of user credentials is sent as x-goog-user-project, and nothing when there is none", async (t) => {
  // made-up credentials; the token refresh is mocked, so Google's library sends nothing
  t.mock.method(UserRefreshClient.prototype, "refreshTokenNoCache", async () => ({ tokens: { access_token: "fake", expiry_date: Date.now() + 36e5 } }));
  const dir = mkdtempSync(join(tmpdir(), "ga4-axi-"));
  const file = join(dir, "adc.json");
  const before = { ...process.env };
  t.after(() => {
    rmSync(dir, { recursive: true });
    process.env = before;
  });
  delete process.env.GOOGLE_CLOUD_QUOTA_PROJECT;
  process.env.GOOGLE_APPLICATION_CREDENTIALS = file;
  process.env.GOOGLE_CLOUD_PROJECT = "other"; // keeps the library from asking gcloud
  for (const env of [{ GA4_CONFIG_DIR: dir }, { GA4_OAUTH_TOKEN: file }]) {
    for (const quota of ["my-quota", undefined]) {
      writeFileSync(file, JSON.stringify({ type: "authorized_user", client_id: "i", client_secret: "s", refresh_token: "r", quota_project_id: quota }));
      const { calls } = await run(["ads-links", "1"], { env, getAuthHeaders: googleHeaders });
      assert.equal(calls[0].headers.authorization, "Bearer fake");
      assert.equal(calls[0].headers["x-goog-user-project"], quota);
    }
  }
});

test("--help works for every command without a request", async () => {
  for (const name of COMMANDS) {
    const r = await run([name, "--help"]);
    assert.equal(r.code, 0, name);
    assert.equal(r.calls.length, 0);
    assert.match(r.out, new RegExp(`command: ${name}\\ndescription: .+\\nusage: .*ga4-axi ${name}`));
  }
  const top = (await run(["--help"])).out;
  for (const name of COMMANDS) assert.ok(top.includes(name), name);
});

test("auth: the first source set wins; a broken saved file is an error, not a silent fall-through", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ga4-axi-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const env = { GA4_CONFIG_DIR: dir };
  assert.match((await run(["auth", "status"], { env })).out, /auth: adc/);
  writeFileSync(join(dir, "credentials.json"), JSON.stringify({ refresh_token: "x" }));
  assert.match((await run(["auth"], { env })).out, /auth: "?oauth-user \(.*credentials\.json/);
  assert.match((await run(["auth"], { env: { ...env, GA4_OAUTH_TOKEN: "/t.json" } })).out, /oauth-user \(\/t\.json/);
  assert.match((await run(["auth"], { env: { ...env, GA4_OAUTH_TOKEN: "/t.json", GA4_SERVICE_ACCOUNT_KEY: "/k.json" } })).out, /service-account \(\/k\.json/);
  writeFileSync(join(dir, "credentials.json"), "{");
  assert.equal((await run(["auth"], { env })).code, 1);
});

test("auth login --manual asks for the read-only scope only; --code without a code is a usage error", async () => {
  const env = { GA4_CLIENT_ID: "id.apps.googleusercontent.com", GA4_CLIENT_SECRET: "s", GA4_CONFIG_DIR: "/nonexistent" };
  const m = await run(["auth", "login", "--manual"], { env });
  assert.match(m.out, /redirect_uri=http%3A%2F%2F127\.0\.0\.1%3A8765/);
  assert.match(m.out, /scope=https%3A%2F%2Fwww\.googleapis\.com%2Fauth%2Fanalytics\.readonly&/);
  const c = await run(["auth", "login", "--code", "http://127.0.0.1:8765/?error=access_denied"], { env });
  assert.equal(c.code, 2);
});

test("auth login --manual says to repeat the client flags unless the variables hold them, and never prints the secret", async () => {
  const env = { GA4_CONFIG_DIR: "/nonexistent" };
  const vars = { ...env, GA4_CLIENT_ID: "my-id", GA4_CLIENT_SECRET: "my-secret" };
  const argv = ["auth", "login", "--manual", "--client-id", "my-id", "--client-secret", "my-secret"];
  const byFlags = await run(argv, { env });
  assert.match(byFlags.out, /auth login --client-id <id> --client-secret <secret> --code/);
  assert.match(byFlags.out, /Repeat both client flags/);
  const byVars = await run(argv.slice(0, 3), { env: vars });
  assert.match(byVars.out, /auth login --code/);
  assert.doesNotMatch(byVars.out, /Repeat both/);
  for (const r of [byFlags, byVars]) assert.doesNotMatch(r.out, /my-secret/);
});

test("home lists the properties", async () => {
  const env = { GA4_CONFIG_DIR: "/nonexistent" };
  const r = await run([], { env, route: () => ({ accountSummaries: [{ account: "accounts/9", displayName: "Acme", propertySummaries: [{ property: "properties/1", displayName: "Site" }] }] }) });
  assert.match(r.out, /properties\[1\]\{property,name,account,account_id,type\}/);
});

test("update prints the repository steps and never asks npm", async (t) => {
  const fetched = t.mock.method(globalThis, "fetch", async () => { throw new Error("no network"); });
  for (const flags of [[], ["--check"], ["--help"]]) {
    const r = await run(["update", ...flags]);
    assert.equal(r.code, 0);
    assert.match(r.out, /`git pull`[\s\S]*CLI\/ga4-axi: `npm install`/);
    assert.equal(r.calls.length, 0);
  }
  assert.equal(fetched.mock.callCount(), 0);
  assert.doesNotMatch((await run(["--help"])).out, /built-in|latest published/);
});
