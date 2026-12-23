// Runs the CLI in-process against a mocked Microsoft Advertising API: no credentials or network needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";

const TOKEN = "test-access-token-not-a-secret";
const future = () => new Date(Date.now() + 3600_000).toISOString();
const past = () => new Date(Date.now() - 3600_000).toISOString();

function credsFile(creds) {
  const path = join(mkdtempSync(join(tmpdir(), "msads-axi-")), "credentials.json");
  if (creds) writeFileSync(path, JSON.stringify(creds));
  return path;
}
const goodCreds = (extra = {}) => ({ access_token: TOKEN, developer_token: "dev", token_expiry: future(), customer_id: "111", ...extra });

/** A single-file ZIP (stored, no compression), like Microsoft's report downloads. */
function zip(name, text) {
  const data = Buffer.from(text);
  const n = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(n.length, 26);
  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt32LE(data.length, 20);
  cd.writeUInt32LE(data.length, 24);
  cd.writeUInt16LE(n.length, 28);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(46 + n.length, 12);
  eocd.writeUInt32LE(30 + n.length + data.length, 16);
  return Buffer.concat([local, n, data, cd, n, eocd]);
}

/**
 * routes: { "<last two path segments>": body | (reqBody, call) => body | {status, body} | {bytes} }
 * e.g. "Campaigns/QueryByAccountId". A route given an array is consumed one reply per call.
 */
async function run(argv, { routes = {}, creds = goodCreds(), path, env = {} } = {}) {
  let out = "";
  let err = "";
  const calls = [];
  const file = path ?? credsFile(creds);
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const key = u.pathname.split("/").slice(-2).join("/");
    const body = typeof init.body === "string" ? JSON.parse(init.body) : init.body;
    calls.push({ url: u, key, init, body });
    let r = routes[key] ?? routes[u.href];
    if (Array.isArray(r)) r = r.length > 1 ? r.shift() : r[0];
    if (typeof r === "function") r = r(body, calls.at(-1));
    if (r === undefined) throw new Error(`unmocked ${u.href}`);
    if (r.bytes) return { ok: true, status: 200, arrayBuffer: async () => r.bytes, text: async () => "" };
    const status = r.status ?? 200;
    const payload = r.status ? r.body : r;
    return { ok: status < 400, status, text: async () => JSON.stringify(payload ?? {}), json: async () => payload };
  };
  const write = process.stderr.write;
  process.stderr.write = (s) => ((err += s), true);
  process.exitCode = 0;
  try {
    await main({ argv, env: { MICROSOFT_ADS_CREDENTIALS: file, MICROSOFT_ADS_POLL_MS: "0", ...env }, fetchImpl, stdout: { write: (s) => (out += s) } });
  } finally {
    process.stderr.write = write;
  }
  const code = process.exitCode;
  process.exitCode = 0;
  return { out, err, code, calls, file };
}

const USER = { "User/Query": { User: { Id: 42, UserName: "someone" }, CustomerRoles: [] } };

test("home: auth status and live accounts, never the token", async () => {
  const accounts = [
    { Id: 1, Name: "Shop", Number: "X1", AccountLifeCycleStatus: "Active", CurrencyCode: "EUR" },
    { Id: 2, Name: "Old", Number: "X2", AccountLifeCycleStatus: "Inactive", CurrencyCode: "EUR" },
  ];
  const r = await run([], { routes: { ...USER, "Accounts/Search": { Accounts: accounts } } });
  assert.equal(r.code, 0);
  assert.match(r.out, /token: "valid until/);
  assert.match(r.out, /developer_token: set/);
  assert.match(r.out, /accounts\[1\]\{Id,Name,AccountLifeCycleStatus,CurrencyCode\}:\n\s+1,Shop,Active,EUR/);
  assert.doesNotMatch(r.out, new RegExp(TOKEN));
  const search = r.calls.find((c) => c.key === "Accounts/Search");
  assert.deepEqual(search.body.Predicates, [{ Field: "UserId", Operator: "Equals", Value: "42" }]);
  assert.equal(search.init.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(search.init.headers.DeveloperToken, "dev");
  assert.equal(search.init.headers.CustomerId, "111");
});

test("home without credentials says how to log in, makes no call, exits 0", async () => {
  const r = await run([], { path: join(tmpdir(), "msads-axi-nope", "credentials.json") });
  assert.equal(r.code, 0);
  assert.match(r.out, /status: "?missing/); // TOON quotes the value only when the path needs it (Windows)
  assert.match(r.out, /auth login --developer-token/);
  assert.equal(r.calls.length, 0);
});

test("campaigns: defaults, minimal fields, count, status filter", async () => {
  const campaigns = [
    { Id: 10, Name: "Brand", Status: "Active", CampaignType: "Search", DailyBudget: 50, TimeZone: "x" },
    { Id: 11, Name: "Generic", Status: "Paused", CampaignType: "Search", DailyBudget: 20 },
  ];
  const r = await run(["campaigns", "987-654-321"], { routes: { "Campaigns/QueryByAccountId": { Campaigns: campaigns } } });
  assert.equal(r.code, 0);
  const c = r.calls[0];
  assert.equal(c.url.href, "https://campaign.api.bingads.microsoft.com/CampaignManagement/v13/Campaigns/QueryByAccountId");
  assert.equal(c.body.AccountId, "987654321");
  assert.equal(c.body.CampaignType, "Search,Shopping,Audience,DynamicSearchAds,PerformanceMax");
  assert.equal(c.init.headers.CustomerAccountId, "987654321");
  assert.match(r.out, /count: 2\n/);
  assert.match(r.out, /campaigns\[2\]\{Id,Name,Status,CampaignType,DailyBudget\}:\n\s+10,Brand,Active,Search,50/);
  assert.doesNotMatch(r.out, /TimeZone/);
  const f = await run(["campaigns", "987654321", "--status", "Paused"], { routes: { "Campaigns/QueryByAccountId": { Campaigns: campaigns } } });
  assert.match(f.out, /11,Generic,Paused/);
  assert.doesNotMatch(f.out, /Brand/);
});

test("the account ID falls back to the saved default", async () => {
  const r = await run(["campaign", "10"], { creds: goodCreds({ account_id: "555" }), routes: { "Campaigns/QueryByIds": { Campaigns: [{ Id: 10, Name: "Brand", Status: "Active", Settings: [] }] } } });
  assert.equal(r.code, 0);
  assert.equal(r.calls[0].body.AccountId, "555");
  assert.deepEqual(r.calls[0].body.CampaignIds, ["10"]);
  assert.match(r.out, /Name: Brand/);
  assert.doesNotMatch(r.out, /Settings/); // empty values are dropped from detail views
});

test("empty list is a definitive empty state", async () => {
  const r = await run(["ad-groups", "987654321", "111"], { routes: { "AdGroups/QueryByCampaignId": { AdGroups: [] } } });
  assert.equal(r.code, 0);
  assert.match(r.out, /ad_groups: 0 ad_groups in campaign 111/);
});

test("more rows than --limit: 'N of M total' and a hint with the full count", async () => {
  const campaigns = Array.from({ length: 120 }, (_, i) => ({ Id: i, Name: `c${i}`, Status: "Active", CampaignType: "Search", DailyBudget: 1 }));
  const r = await run(["campaigns", "1"], { routes: { "Campaigns/QueryByAccountId": { Campaigns: campaigns } } });
  assert.match(r.out, /count: 50 of 120 total/);
  assert.match(r.out, /campaigns\[50\]/);
  assert.match(r.out, /--limit 120/);
  const all = await run(["campaigns", "1", "--limit", "500"], { routes: { "Campaigns/QueryByAccountId": { Campaigns: campaigns } } });
  assert.match(all.out, /count: 120\n/);
});

test("accounts: a full page of 1,000 points to the next page", async () => {
  const accounts = Array.from({ length: 1000 }, (_, i) => ({ Id: i, Name: `a${i}`, AccountLifeCycleStatus: "Active" }));
  const r = await run(["accounts", "--limit", "5"], { routes: { ...USER, "Accounts/Search": { Accounts: accounts } } });
  assert.match(r.out, /count: 5 of 1000 total/);
  assert.match(r.out, /accounts --page 1/);
});

test("unknown flag is a usage error (exit 2) listing valid flags, before any request", async () => {
  const r = await run(["campaigns", "1", "--bogus", "x"]);
  assert.equal(r.code, 2);
  assert.match(r.out, /unknown flag --bogus/);
  assert.match(r.out, /--status/);
  assert.equal(r.calls.length, 0);
});

test("bad enum, missing positional and bad report column are exit 2 with no request", async () => {
  for (const argv of [["campaigns", "1", "--type", "Radio"], ["ad-group", "1", "2"], ["report", "campaign-performance", "1", "--columns", "Nope"], ["report", "no-such-report"]]) {
    const r = await run(argv);
    assert.equal(r.code, 2, argv.join(" "));
    assert.equal(r.calls.length, 0);
  }
});

test("missing credentials: exit 1 with the login command", async () => {
  const r = await run(["campaigns", "1"], { path: join(tmpdir(), "msads-axi-nope", "credentials.json") });
  assert.equal(r.code, 1);
  assert.match(r.out, /code: AUTH_REQUIRED/);
  assert.match(r.out, /auth login --developer-token/);
  assert.equal(r.calls.length, 0);
});

test("expired token without a refresh token: exit 1 with the fix", async () => {
  const r = await run(["campaigns", "1"], { creds: goodCreds({ token_expiry: past() }) });
  assert.equal(r.code, 1);
  assert.match(r.out, /code: AUTH_EXPIRED/);
  assert.match(r.out, /auth login/);
  assert.equal(r.calls.length, 0);
});

test("expired token with a refresh token: refreshes, uses and saves the new token", async () => {
  const creds = goodCreds({ token_expiry: past(), refresh_token: "r1", client_id: "app" });
  const r = await run(["campaigns", "1"], {
    creds,
    routes: {
      "https://login.microsoftonline.com/common/oauth2/v2.0/token": { access_token: "fresh", refresh_token: "r2", expires_in: 3600 },
      "Campaigns/QueryByAccountId": { Campaigns: [] },
    },
  });
  assert.equal(r.code, 0);
  const tokenCall = r.calls[0];
  assert.equal(tokenCall.init.body.get("grant_type"), "refresh_token");
  assert.equal(tokenCall.init.body.get("refresh_token"), "r1");
  assert.equal(r.calls[1].init.headers.Authorization, "Bearer fresh");
  const saved = JSON.parse(readFileSync(r.file, "utf8"));
  assert.equal(saved.access_token, "fresh");
  assert.equal(saved.refresh_token, "r2");
  assert.ok(new Date(saved.token_expiry) > new Date());
});

test("a rejected refresh token: exit 1 AUTH_EXPIRED with the login command", async () => {
  const r = await run(["campaigns", "1"], {
    creds: goodCreds({ token_expiry: past(), refresh_token: "r1", client_id: "app" }),
    routes: { "https://login.microsoftonline.com/common/oauth2/v2.0/token": { status: 400, body: { error: "invalid_grant", error_description: "AADSTS70008: expired" } } },
  });
  assert.equal(r.code, 1);
  assert.match(r.out, /token refresh failed: AADSTS70008/);
  assert.match(r.out, /code: AUTH_EXPIRED/);
});

test("Google-federated credentials send IdentityProvider: Google", async () => {
  const r = await run(["labels", "1"], { creds: goodCreds({ identity_provider: "google" }), routes: { "Labels/QueryByIds": { Labels: [] } } });
  assert.equal(r.calls[0].init.headers.IdentityProvider, "Google");
});

test("HTTP API fault: message and error code surfaced, exit 1", async () => {
  const fault = { TrackingId: "t", Type: "ApiFault", Errors: [{ Code: 1102, ErrorCode: "CampaignServiceInvalidAccountId", Message: "The account ID is invalid." }] };
  const r = await run(["campaigns", "1"], { routes: { "Campaigns/QueryByAccountId": { status: 400, body: fault } } });
  assert.equal(r.code, 1);
  assert.match(r.out, /CampaignServiceInvalidAccountId: The account ID is invalid/);
  assert.match(r.out, /accounts/);
});

test("expired token reported by the API maps to AUTH_EXPIRED with the login fix", async () => {
  const fault = { Type: "AdApiFaultDetail", Errors: [{ Code: 109, ErrorCode: "AuthenticationTokenExpired", Message: "The token has expired." }] };
  const r = await run(["campaigns", "1"], { routes: { "Campaigns/QueryByAccountId": { status: 401, body: fault } } });
  assert.equal(r.code, 1);
  assert.match(r.out, /code: AUTH_EXPIRED/);
  assert.match(r.out, /auth login/);
});

test("operation errors inside a 200 are errors, exit 1", async () => {
  const r = await run(["budget-opportunities", "1"], { routes: { "BudgetOpportunities/Query": { Opportunities: null, OperationErrors: [{ Code: 4503, ErrorCode: "AccountNotEligible", Message: "Not eligible." }] } } });
  assert.equal(r.code, 1);
  assert.match(r.out, /AccountNotEligible: Not eligible/);
});

test("partial errors inside a 200: a lone null item fails, mixed results show partial_errors", async () => {
  const bad = { Campaigns: [null], PartialErrors: [{ Code: 1100, ErrorCode: "CampaignServiceInvalidCampaignId", Index: 0, Message: "The campaign ID is invalid." }] };
  const r = await run(["campaign", "1", "99"], { routes: { "Campaigns/QueryByIds": bad } });
  assert.equal(r.code, 1);
  assert.match(r.out, /campaign 99 not found in account 1: CampaignServiceInvalidCampaignId/);
  const mixed = { Audiences: [{ Id: 5, Name: "Buyers", Type: "RemarketingList" }, null], PartialErrors: [{ Code: 4000, ErrorCode: "AudienceIdInvalid", Index: 1, Message: "Bad audience." }] };
  const m = await run(["audiences", "1"], { routes: { "Audiences/QueryByIds": mixed } });
  assert.equal(m.code, 0);
  assert.match(m.out, /count: 1\n/);
  assert.match(m.out, /partial_errors\[1\]/);
  assert.match(m.out, /AudienceIdInvalid/);
});

const CSV = '"TimePeriod","CampaignName","Impressions","Clicks","Spend"\r\n"2026-01-01","Brand","100","5","2.50"\r\n"2026-01-02","Brand, Inc","80","4","1.75"\r\n';

test("report flow: submit, poll until Success, download the ZIP, parse CSV rows; progress on stderr only", async () => {
  const r = await run(["campaign-stats", "1", "--start", "2026-01-01", "--end", "2026-01-31", "--campaign", "10", "--segments", "device"], {
    routes: {
      "GenerateReport/Submit": { ReportRequestId: "rep_1" },
      "GenerateReport/Poll": [{ ReportRequestStatus: { Status: "Pending" } }, { ReportRequestStatus: { Status: "Success", ReportDownloadUrl: "https://download.example/r.zip" } }],
      "https://download.example/r.zip": { bytes: zip("r.csv", CSV) },
    },
  });
  assert.equal(r.code, 0, r.out);
  const req = r.calls[0].body.ReportRequest;
  assert.equal(r.calls[0].url.href, "https://reporting.api.bingads.microsoft.com/Reporting/v13/GenerateReport/Submit");
  assert.equal(req.Type, "CampaignPerformanceReportRequest");
  assert.equal(req.Aggregation, "Daily");
  assert.equal(req.Format, "Csv");
  assert.ok(req.Columns.includes("DeviceType"));
  assert.deepEqual(req.Time, { CustomDateRangeStart: { Year: 2026, Month: 1, Day: 1 }, CustomDateRangeEnd: { Year: 2026, Month: 1, Day: 31 } });
  assert.deepEqual(req.Scope, { Campaigns: [{ AccountId: "1", CampaignId: "10" }] });
  assert.equal(r.calls.filter((c) => c.key === "GenerateReport/Poll").length, 2);
  assert.match(r.out, /count: 2 rows/);
  assert.match(r.out, /rows\[2\]\{TimePeriod,CampaignName,Impressions,Clicks,Spend\}/);
  assert.match(r.out, /"Brand, Inc"/);
  assert.match(r.err, /rep_1: Pending/);
  assert.doesNotMatch(r.out, /Pending/);
});

test("report without dates uses LastSevenDays; Summary drops TimePeriod", async () => {
  const r = await run(["report", "search-query-performance", "1", "--granularity", "Summary"], {
    routes: { "GenerateReport/Submit": { ReportRequestId: "rep_2" }, "GenerateReport/Poll": { ReportRequestStatus: { Status: "Success" } } },
  });
  assert.equal(r.code, 0);
  const req = r.calls[0].body.ReportRequest;
  assert.equal(req.Type, "SearchQueryPerformanceReportRequest");
  assert.deepEqual(req.Time, { PredefinedTime: "LastSevenDays" });
  assert.ok(!req.Columns.includes("TimePeriod"));
  assert.match(r.out, /rows: 0 rows for search-query-performance in account 1/); // Success without a URL = no data
});

test("report status Error is exit 1", async () => {
  const r = await run(["ad-stats", "1"], { routes: { "GenerateReport/Submit": { ReportRequestId: "rep_3" }, "GenerateReport/Poll": { ReportRequestStatus: { Status: "Error" } } } });
  assert.equal(r.code, 1);
  assert.match(r.out, /code: REPORT_ERROR/);
});

test("--async submits only; report-status and report-download finish the job", async () => {
  const a = await run(["keyword-stats", "1", "--async"], { routes: { "GenerateReport/Submit": { ReportRequestId: "rep_4" } } });
  assert.match(a.out, /report_request_id: rep_4/);
  assert.match(a.out, /report-download rep_4 --account-id 1/);
  assert.equal(a.calls.length, 1);
  const ready = { ReportRequestStatus: { Status: "Success", ReportDownloadUrl: "https://download.example/r.zip" } };
  const s = await run(["report-status", "rep_4", "--account-id", "1"], { routes: { "GenerateReport/Poll": ready } });
  assert.match(s.out, /status: Success/);
  assert.match(s.out, /download: ready/);
  const d = await run(["report-download", "rep_4", "--limit", "1"], { routes: { "GenerateReport/Poll": ready, "https://download.example/r.zip": { bytes: zip("r.csv", CSV) } } });
  assert.match(d.out, /count: 1 of 2 rows/);
  assert.match(d.out, /--limit 2/);
});

test("microsoft-ads-cli's report form still works: report <account> --type X --columns …", async () => {
  const r = await run(["report", "1", "--type", "GeographicPerformanceReportRequest", "--columns", "TimePeriod,Country,Clicks", "--start", "2026-01-01", "--end", "2026-01-02"], {
    routes: { "GenerateReport/Submit": { ReportRequestId: "rep_5" }, "GenerateReport/Poll": { ReportRequestStatus: { Status: "Success" } } },
  });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.calls[0].body.ReportRequest.Columns, ["TimePeriod", "Country", "Clicks"]);
});

test("report types list and per-type help come from the WSDL, no request", async () => {
  const l = await run(["report"]);
  assert.match(l.out, /share-of-voice/);
  assert.match(l.out, /product-dimension-performance/);
  const h = await run(["report", "share-of-voice", "--help"]);
  assert.match(h.out, /ImpressionSharePercent/);
  assert.equal(l.calls.length + h.calls.length, 0);
});

test("keyword-ideas sends typed search parameters and summarizes monthly searches", async () => {
  const r = await run(["keyword-ideas", "1", "running shoes"], {
    routes: { "KeywordIdeas/Query": { KeywordIdeas: [{ Keyword: "running shoes", Competition: "High", SuggestedBid: 1.2, MonthlySearchCounts: [300, 100, 200] }] } },
  });
  assert.equal(r.code, 0, r.out);
  const b = r.calls[0].body;
  assert.equal(r.calls[0].url.href, "https://adinsight.api.bingads.microsoft.com/AdInsight/v13/KeywordIdeas/Query");
  assert.deepEqual(b.SearchParameters[0], { Type: "QuerySearchParameter", Queries: ["running shoes"] });
  assert.deepEqual(b.SearchParameters[2].Locations, [{ Type: "LocationCriterion", LocationId: "190" }]);
  assert.match(r.out, /running shoes,200,300,High,1.2/);
});

test("negative keywords on a campaign are flattened to one row per keyword", async () => {
  const r = await run(["negative-keywords", "1", "--campaign", "10"], {
    routes: { "NegativeKeywords/QueryByEntityIds": { EntityNegativeKeywords: [{ EntityId: 10, EntityType: "Campaign", NegativeKeywords: [{ Id: 1, Text: "free", MatchType: "Phrase" }] }] } },
  });
  assert.match(r.out, /negative_keywords\[1\]\{Id,Text,MatchType,EntityId\}:\n\s+1,free,Phrase,10/);
});

test("long text is truncated with its size; --full shows it", async () => {
  const tags = { UetTags: [{ Id: 1, Name: "t", TrackingScript: "x".repeat(900) }] };
  const s = await run(["uet-tags", "1", "--fields", "Id,TrackingScript"], { routes: { "UetTags/QueryByIds": tags } });
  assert.match(s.out, /truncated, 900 chars total/);
  const f = await run(["uet-tags", "1", "--fields", "Id,TrackingScript", "--full"], { routes: { "UetTags/QueryByIds": tags } });
  assert.doesNotMatch(f.out, /truncated/);
});

test("api escape hatch: read operations pass through, writes are refused (exit 2)", async () => {
  const ok = await run(["api", "customer", "User/Query", "--body", '{"UserId":null}'], { routes: USER });
  assert.equal(ok.code, 0);
  assert.match(ok.out, /UserName: someone/);
  const no = await run(["api", "campaign", "Campaigns", "--body", "{}"]);
  assert.equal(no.code, 2);
  assert.match(no.out, /read-only/);
  assert.equal(no.calls.length, 0);
});

test("command --help shows usage, defaults and examples without credentials or requests", async () => {
  const r = await run(["keywords", "--help"], { path: join(tmpdir(), "msads-axi-nope", "credentials.json") });
  assert.equal(r.code, 0);
  assert.match(r.out, /usage: "microsoft-ads-axi keywords \[account-id\] <ad-group-id>/);
  assert.match(r.out, /examples/);
  assert.equal(r.calls.length, 0);
});

test("auth login: browser-free flow exchanges the code on the localhost redirect and saves credentials", async () => {
  const file = credsFile(null);
  let out = "";
  let err = "";
  const tokenCalls = [];
  const fetchImpl = async (url, init) => {
    tokenCalls.push({ url: String(url), body: init.body });
    return { ok: true, status: 200, json: async () => ({ access_token: "new", refresh_token: "rt", expires_in: 3600 }) };
  };
  const write = process.stderr.write;
  process.stderr.write = (s) => ((err += s), true);
  process.exitCode = 0;
  try {
    const done = main({
      argv: ["auth", "login", "--developer-token", "dev", "--client-id", "app", "--no-browser", "--account-id", "555"],
      env: { MICROSOFT_ADS_CREDENTIALS: file },
      fetchImpl,
      stdout: { write: (s) => (out += s) },
    });
    let port;
    for (let i = 0; i < 200 && !port; i++) {
      port = err.match(/redirect_uri=http%3A%2F%2Flocalhost%3A(\d+)/)?.[1];
      if (!port) await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(port, err);
    assert.match(err, /login\.microsoftonline\.com\/common\/oauth2\/v2\.0\/authorize\?client_id=app/);
    const page = await fetch(`http://127.0.0.1:${port}/?code=abc`);
    assert.match(await page.text(), /Authorization successful/);
    await done;
  } finally {
    process.stderr.write = write;
  }
  assert.equal(process.exitCode, 0);
  process.exitCode = 0;
  assert.equal(tokenCalls[0].body.get("code"), "abc");
  assert.equal(tokenCalls[0].body.get("redirect_uri"), `http://localhost:${err.match(/localhost%3A(\d+)/)[1]}`);
  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(saved.access_token, "new");
  assert.equal(saved.refresh_token, "rt");
  assert.equal(saved.developer_token, "dev");
  assert.equal(saved.account_id, "555");
  assert.match(out, /auth: saved/);
  assert.doesNotMatch(out, /new|rt\b/);
});

test("auth login --manual prints a link; --code exchanges the pasted URL's code with the same redirect and saves", async () => {
  const path = credsFile({});
  const base = ["auth", "login", "--developer-token", "dt", "--client-id", "cid"];
  const m = await run([...base, "--manual"], { path });
  assert.match(m.out, /redirect_uri=http%3A%2F%2Flocalhost%3A8765/);
  assert.equal(m.calls.length, 0);
  const c = await run([...base, "--code", "http://localhost:8765/?code=abc&session_state=x"], { path, routes: { "v2.0/token": { access_token: "a", refresh_token: "r", expires_in: 3600 } } });
  assert.equal(c.code, 0);
  assert.equal(c.calls[0].body.get("code"), "abc");
  assert.equal(c.calls[0].body.get("redirect_uri"), "http://localhost:8765");
  assert.equal(JSON.parse(readFileSync(path, "utf8")).refresh_token, "r");
});

test("update prints the repository steps and never asks npm", async (t) => {
  const fetched = t.mock.method(globalThis, "fetch", async () => { throw new Error("no network"); });
  for (const flags of [[], ["--check"], ["--help"]]) {
    const r = await run(["update", ...flags]);
    assert.equal(r.code, 0);
    assert.match(r.out, /`git pull`[\s\S]*CLI\/microsoft-ads-axi: `npm install`/);
    assert.equal(r.calls.length, 0);
  }
  assert.equal(fetched.mock.callCount(), 0);
  assert.doesNotMatch((await run(["--help"])).out, /built-in|latest published/);
});
