// Runs the CLI in-process against a mocked Google Ads API: no credentials or network needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";

const CID = "1234567890";
const tmp = () => mkdtempSync(join(tmpdir(), "google-ads-axi-"));
const TOKENS = { GOOGLE_ADS_ACCESS_TOKEN: "at", GOOGLE_ADS_DEVELOPER_TOKEN: "dt" };

// `reply(url, body)` returns { status, body } or a body (status 200).
async function run(argv, { reply = () => ({}), env = TOKENS } = {}) {
  let out = "";
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const body = init.body && String(init.body).startsWith("{") ? JSON.parse(init.body) : init.body;
    calls.push({ url: String(url), init, body });
    let r = reply(String(url), body, calls.length);
    if (!r || r.status === undefined) r = { status: 200, body: r ?? {} };
    return { ok: r.status < 400, status: r.status, text: async () => JSON.stringify(r.body) };
  };
  process.exitCode = 0;
  await main({ argv, env: { GOOGLE_ADS_CREDENTIALS: join(tmp(), "none.json"), ...env }, fetchImpl, stdout: { write: (s) => (out += s) } });
  const code = process.exitCode;
  process.exitCode = 0;
  return { out, code, calls };
}

test("home view shows auth source and accessible accounts", async () => {
  const r = await run([], { reply: () => ({ resourceNames: [`customers/${CID}`, "customers/2222222222"] }) });
  assert.equal(r.code, 0);
  assert.match(r.calls[0].url, /\/v26\/customers:listAccessibleCustomers$/);
  assert.equal(r.calls[0].init.headers["developer-token"], "dt");
  assert.match(r.out, /source: env GOOGLE_ADS_ACCESS_TOKEN/);
  assert.match(r.out, /count: 2/);
  assert.match(r.out, new RegExp(`campaigns ${CID}`));
  assert.doesNotMatch(r.out, /\bat\b|\bdt\b/); // no secret values
});

test("home view without credentials explains the fix and calls nothing", async () => {
  const r = await run([], { env: {} });
  assert.equal(r.code, 0);
  assert.equal(r.calls.length, 0);
  assert.match(r.out, /source: missing/);
  assert.match(r.out, /auth login/);
});

test("report with defaults: GAQL, status filter, count of total, micros converted", async () => {
  const results = Array.from({ length: 50 }, (_, i) => ({
    campaign: { id: String(i), name: `C${i}`, status: "ENABLED", advertisingChannelType: "SEARCH", biddingStrategyType: "TARGET_CPA" },
  }));
  const r = await run(["campaigns", "123-456-7890"], { reply: () => ({ results, totalResultsCount: "847" }) });
  assert.equal(r.code, 0);
  const c = r.calls[0];
  assert.match(c.url, new RegExp(`/v26/customers/${CID}/googleAds:search$`));
  assert.equal(
    c.body.query,
    "SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type, campaign.bidding_strategy_type FROM campaign WHERE campaign.status != 'REMOVED' ORDER BY campaign.name LIMIT 50",
  );
  assert.equal(c.body.searchSettings.returnTotalResultsCount, true);
  assert.match(r.out, /count: 50 of 847 total/);
  assert.match(r.out, /campaigns\[50\]\{id,name,status,advertising_channel_type,bidding_strategy_type\}/);
  assert.match(r.out, /--limit 250/);
});

test("stats report: default period, money from micros, zero metrics filled, totals row", async () => {
  const r = await run(["campaign-stats", CID], {
    reply: () => ({
      results: [{ campaign: { id: "1", name: "Brand" }, metrics: { impressions: "1000", clicks: "50", costMicros: "12345678", conversions: 3.5 } }, { campaign: { id: "2", name: "Generic" }, metrics: { impressions: "10" } }],
      totalResultsCount: "2",
      summaryRow: { metrics: { impressions: "1010", clicks: "50", costMicros: "12345678", conversions: 3.5 } },
    }),
  });
  assert.equal(r.code, 0);
  const q = r.calls[0].body.query;
  assert.match(q, /metrics\.cost_micros/);
  assert.match(q, /WHERE segments\.date DURING LAST_30_DAYS ORDER BY metrics\.cost_micros DESC LIMIT 50$/);
  assert.equal(r.calls[0].body.searchSettings.returnSummaryRow, true);
  assert.match(r.out, /period: LAST_30_DAYS/);
  assert.match(r.out, /campaign_stats\[2\]\{id,name,impressions,clicks,cost,conversions\}/);
  assert.match(r.out, /"1",Brand,1000,50,12.35,3.5/);
  assert.match(r.out, /"2",Generic,10,0,0,0/);
  assert.match(r.out, /totals:/);
  assert.match(r.out, /money: /);
});

test("empty state names the account and filters", async () => {
  const r = await run(["search-terms", CID, "--during", "last_7_days"], { reply: () => ({ results: [], totalResultsCount: "0" }) });
  assert.equal(r.code, 0);
  assert.match(r.out, /search_terms: 0 rows for account 1234567890 \(LAST_7_DAYS\)/);
  assert.match(r.out, /--during LAST_MONTH/);
});

test("unknown flag is a usage error (exit 2) that lists valid flags, before any request", async () => {
  const r = await run(["campaigns", CID, "--bogus", "1"]);
  assert.equal(r.code, 2);
  assert.match(r.out, /unknown flag --bogus/);
  assert.match(r.out, /--status/);
  assert.equal(r.calls.length, 0);
});

test("bad values are usage errors: customer id, dates, enums", async () => {
  for (const argv of [["campaigns", "12"], ["campaign-stats", CID, "--start", "2026-13-45"], ["campaign-stats", CID, "--during", "FOREVER"], ["assets", CID, "--type", "GIF"], ["campaigns"]]) {
    const r = await run(argv);
    assert.equal(r.code, 2, argv.join(" "));
    assert.equal(r.calls.length, 0);
  }
});

test("missing credentials is exit 1 with the fix", async () => {
  const r = await run(["campaigns", CID], { env: {} });
  assert.equal(r.code, 1);
  assert.match(r.out, /no Google Ads credentials found/);
  assert.match(r.out, /auth login/);
  assert.equal(r.calls.length, 0);
});

test("API errors are shaped from GoogleAdsFailure with a hint", async () => {
  const body = {
    error: {
      code: 403, message: "The caller does not have permission", status: "PERMISSION_DENIED",
      details: [{ "@type": "type.googleapis.com/google.ads.googleads.v23.errors.GoogleAdsFailure", errors: [{ errorCode: { authorizationError: "USER_PERMISSION_DENIED" }, message: "User doesn't have permission to access customer." }], requestId: "req-1" }],
    },
  };
  const r = await run(["campaigns", CID], { reply: () => ({ status: 403, body }) });
  assert.equal(r.code, 1);
  assert.match(r.out, /Google Ads API 403: User doesn't have permission to access customer\. \(request id req-1\)/);
  assert.match(r.out, /USER_PERMISSION_DENIED/);
  assert.match(r.out, /GOOGLE_ADS_LOGIN_CUSTOMER_ID/);
});

test("query passes GAQL through, adds a LIMIT, flattens nested fields and converts micros", async () => {
  const gaql = "SELECT campaign.name, ad_group.name, metrics.cost_micros, metrics.average_cpc FROM ad_group WHERE segments.date DURING LAST_7_DAYS";
  const r = await run(["query", CID, gaql, "--limit", "10"], {
    reply: () => ({ results: [{ campaign: { name: "C" }, adGroup: { name: "G" }, metrics: { costMicros: "2500000", averageCpc: 123456.7 } }], totalResultsCount: "1" }),
  });
  assert.equal(r.code, 0);
  assert.equal(r.calls[0].body.query, `${gaql} LIMIT 10`);
  assert.match(r.out, /rows\[1\]\{campaign_name,name,cost,average_cpc\}/);
  assert.match(r.out, /C,G,2.5,0.12/);
  assert.match(r.out, /limit: LIMIT 10 added/);
});

test("query keeps its own LIMIT; --dry-run sends nothing and needs no credentials", async () => {
  const gaql = "SELECT campaign.id FROM campaign LIMIT 5";
  const r = await run(["query", CID, gaql, "--dry-run"], { env: {} });
  assert.equal(r.code, 0);
  assert.equal(r.calls.length, 0);
  assert.match(r.out, /SELECT campaign.id FROM campaign LIMIT 5"?$/m);
});

test("pagination follows nextPageToken up to --limit and reports the total", async () => {
  const page = (n, start) => Array.from({ length: n }, (_, i) => ({ campaign: { id: String(start + i) } }));
  const r = await run(["campaigns", CID, "--limit", "15000", "--fields", "campaign.id"], {
    reply: (url, body) => (body.pageToken ? { results: page(5000, 10000) } : { results: page(10000, 0), nextPageToken: "p2", totalResultsCount: "20000" }),
  });
  assert.equal(r.code, 0);
  assert.equal(r.calls.length, 2);
  assert.equal(r.calls[1].body.pageToken, "p2");
  assert.match(r.out, /count: 15000 of 20000 total/);
});

test("filters on a segmenting resource add the field; --fields + appends; --status ALL drops the filter", async () => {
  const r = await run(["geo-stats", CID, "--campaign", "42", "--dry-run"]);
  assert.match(r.out, /campaign\.id = 42/);
  assert.match(r.out, /SELECT [^"]*campaign\.id FROM geographic_view/);
  const r2 = await run(["ad-groups", CID, "--fields", "+ad_group.cpc_bid_micros", "--status", "ALL", "--dry-run"]);
  assert.match(r2.out, /campaign\.name, ad_group\.cpc_bid_micros FROM ad_group/);
  assert.doesNotMatch(r2.out, /REMOVED/);
});

test("geo-stats adds country names from geo_target_constant", async () => {
  const r = await run(["geo-stats", CID], {
    reply: (url, body) =>
      body.query.includes("geo_target_constant")
        ? { results: [{ geoTargetConstant: { id: "2840", name: "United States" } }] }
        : { results: [{ geographicView: { countryCriterionId: "2840", locationType: "LOCATION_OF_PRESENCE" }, metrics: { clicks: "3" } }], totalResultsCount: "1" },
  });
  assert.equal(r.code, 0);
  assert.match(r.out, /\{country_criterion_id,country,location_type,/);
  assert.match(r.out, /United States/);
});

test("detail command shows one object; not found is exit 1", async () => {
  const r = await run(["campaign", CID, "99"], { reply: () => ({ results: [{ campaign: { id: "99", name: "X", status: "PAUSED" } }] }) });
  assert.equal(r.code, 0);
  assert.match(r.calls[0].body.query, /WHERE campaign\.id = 99 LIMIT 1$/);
  assert.match(r.out, /campaign:\n  id: "99"\n  name: X/);
  const nf = await run(["campaign", CID, "98"], { reply: () => ({ results: [] }) });
  assert.equal(nf.code, 1);
  assert.match(nf.out, /not found/);
});

test("change-history filters on a datetime range with an inclusive end date", async () => {
  const r = await run(["change-history", CID, "--start", "2026-12-01", "--end", "2026-12-10", "--dry-run"]);
  assert.match(r.out, /change_event\.change_date_time >= '2026-12-01' AND change_event\.change_date_time <= '2026-12-11'/);
  assert.match(r.out, /ORDER BY change_event\.change_date_time DESC LIMIT 50/);
});

test("expired token in the credentials file is refreshed and saved; login customer id sent", async () => {
  const file = join(tmp(), "credentials.json");
  writeFileSync(file, JSON.stringify({ developer_token: "dt", client_id: "ci", client_secret: "cs", refresh_token: "rt", access_token: "old", token_expiry: "2000-01-01T00:00:00Z", login_customer_id: "111-222-3333" }));
  const r = await run(["customers"], {
    env: { GOOGLE_ADS_CREDENTIALS: file },
    reply: (url) => (url.includes("oauth2") ? { access_token: "new", expires_in: 3600 } : { resourceNames: [`customers/${CID}`] }),
  });
  assert.equal(r.code, 0);
  assert.match(r.calls[0].url, /oauth2\.googleapis\.com\/token/);
  assert.equal(r.calls[1].init.headers.Authorization, "Bearer new");
  assert.equal(r.calls[1].init.headers["login-customer-id"], "1112223333");
  assert.equal(JSON.parse(readFileSync(file, "utf8")).access_token, "new");
});

test("command help lists flags, defaults and examples without calling the API", async () => {
  const r = await run(["keyword-stats", "--help"]);
  assert.equal(r.code, 0);
  assert.equal(r.calls.length, 0);
  assert.match(r.out, /default_fields: /);
  assert.match(r.out, /--during/);
  assert.match(r.out, /examples\[/);
});

test("fields queries GoogleAdsFieldService", async () => {
  const r = await run(["fields", "campaign"], {
    reply: (url, body) =>
      body.query.includes("LIKE")
        ? { results: [{ name: "campaign.name", dataType: "STRING", filterable: true, sortable: true }, { name: "campaign.id", dataType: "INT64", filterable: true }] }
        : { results: [{ name: "campaign", metrics: ["metrics.clicks"], segments: ["segments.date"], attributeResources: ["customer"] }] },
  });
  assert.equal(r.code, 0);
  assert.match(r.calls[0].url, /\/v26\/googleAdsFields:search$/);
  assert.match(r.out, /fields\[2\]\{name,data_type,filterable,sortable\}/);
  assert.match(r.out, /campaign\.id,INT64/); // sorted
  assert.match(r.out, /metrics: "?1 selectable: metrics.clicks/);
});

test("auth login --manual prints a link; --code exchanges the pasted URL's code with the same redirect and saves", async () => {
  const dir = tmp();
  const env = { GOOGLE_ADS_DEVELOPER_TOKEN: "dt", GOOGLE_ADS_CLIENT_ID: "cid", GOOGLE_ADS_CLIENT_SECRET: "cs", GOOGLE_ADS_CREDENTIALS: join(dir, "c.json") };
  const m = await run(["auth", "login", "--manual"], { env });
  assert.equal(m.calls.length, 0);
  assert.match(m.out, /redirect_uri=http%3A%2F%2F127\.0\.0\.1%3A8765/);
  const c = await run(["auth", "login", "--code", "http://127.0.0.1:8765/?code=abc&scope=x"], { env, reply: () => ({ access_token: "a", refresh_token: "r", expires_in: 3600 }) });
  assert.equal(c.code, 0);
  const sent = new URLSearchParams(c.calls[0].body);
  assert.equal(sent.get("code"), "abc");
  assert.equal(sent.get("redirect_uri"), "http://127.0.0.1:8765");
  assert.equal(JSON.parse(readFileSync(join(dir, "c.json"), "utf8")).refresh_token, "r");
});

test("--json prints the TOON view's data with rows, count, more and total", async () => {
  const reply = () => ({
    results: [{ campaign: { id: "1", name: "Brand" }, metrics: { clicks: "50", costMicros: "12345678" } }],
    totalResultsCount: "7",
    summaryRow: { metrics: { clicks: "90" } },
  });
  const cut = await run(["campaign-stats", CID, "--limit", "1", "--json"], { reply });
  assert.equal(cut.code, 0);
  const d = JSON.parse(cut.out);
  assert.deepEqual(d.rows, [{ id: "1", name: "Brand", impressions: 0, clicks: 50, cost: 12.35, conversions: 0 }]);
  assert.deepEqual([d.count, d.more, d.total, d.period, d.totals.clicks], [1, true, 7, "LAST_30_DAYS", 90]);
  assert.match(d.help[0], /--json --limit 5/);

  const q = JSON.parse((await run(["query", CID, "SELECT campaign.name FROM campaign", "--json"], { reply: () => ({ results: [{ campaign: { name: "C" } }], totalResultsCount: "1" }) })).out);
  assert.deepEqual([q.rows, q.count, q.more], [[{ name: "C" }], 1, false]);
  const qCut = JSON.parse((await run(["query", CID, "SELECT campaign.name FROM campaign LIMIT 1", "--json"], { reply: () => ({ results: [{ campaign: { name: "C" } }], totalResultsCount: "9" }) })).out);
  assert.deepEqual([qCut.count, qCut.more, qCut.total], [1, true, 9]);
  const one = JSON.parse((await run(["campaign", CID, "99", "--json"], { reply: () => ({ results: [{ campaign: { id: "99" } }] }) })).out);
  assert.deepEqual([one.rows[0].id, one.count, one.more], ["99", 1, false]);
  const none = JSON.parse((await run(["search-terms", CID, "--json"], { reply: () => ({ results: [], totalResultsCount: "0" }) })).out);
  assert.deepEqual([none.rows, none.count, none.more], [[], 0, false]);
  assert.match(none.message, /^0 rows/);
  assert.match(JSON.parse((await run(["campaigns", CID, "--json", "--dry-run"])).out).gaql, /^SELECT/);
});

test("--json errors are JSON with the usual exit codes", async () => {
  for (const argv of [["campaigns", CID, "--json", "--bogus"], ["query", CID, "DROP", "--json"], ["nope", "--json"], ["--json", "campaigns", CID], ["customers", "--json"]]) {
    const r = await run(argv);
    assert.equal(r.code, 2, argv.join(" "));
    assert.equal(JSON.parse(r.out).code, "VALIDATION_ERROR");
    assert.equal(r.calls.length, 0);
  }
  const api = await run(["campaigns", CID, "--json"], { reply: () => ({ status: 403, body: { error: { message: "no", status: "PERMISSION_DENIED" } } }) });
  assert.equal(api.code, 1);
  assert.deepEqual(JSON.parse(api.out), { error: "Google Ads API 403: no", code: "PERMISSION_DENIED" });
});

test("update prints the repository steps and never asks npm", async (t) => {
  const fetched = t.mock.method(globalThis, "fetch", async () => { throw new Error("no network"); });
  for (const flags of [[], ["--check"], ["--help"]]) {
    const r = await run(["update", ...flags]);
    assert.equal(r.code, 0);
    assert.match(r.out, /`git pull`[\s\S]*CLI\/google-ads-axi: `npm install`/);
    assert.equal(r.calls.length, 0);
  }
  assert.match(JSON.parse((await run(["update", "--json"])).out).steps[0], /git pull/);
  assert.equal(fetched.mock.callCount(), 0);
  assert.doesNotMatch((await run(["--help"])).out, /built-in|latest published/);
});
