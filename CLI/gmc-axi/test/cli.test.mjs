// Runs the CLI in-process against a mocked Merchant API and token: no credentials or network needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { JWT } from "google-auth-library";
import { main } from "../src/cli.js";

async function run(argv, { replies = [{ status: 200, body: {} }], env = {}, dotenv, getToken = async () => "tok" } = {}) {
  let out = "";
  const calls = [];
  const queue = [...replies];
  const fetchImpl = async (url, init) => {
    calls.push({ url: new URL(url), init, body: init.body ? JSON.parse(init.body) : undefined });
    const r = queue.length > 1 ? queue.shift() : queue[0];
    return { ok: r.status < 400, status: r.status, headers: new Map(), text: async () => JSON.stringify(r.body) };
  };
  const dir = mkdtempSync(join(tmpdir(), "gmc-axi-"));
  if (dotenv) writeFileSync(join(dir, ".env"), dotenv);
  process.exitCode = 0;
  await main({
    argv,
    env: { GMC_ACCOUNT_ID: "123", GMC_CONFIG_DIR: dir, ...env },
    cwd: dir,
    fetchImpl,
    getToken: getToken ?? undefined, // null: the real one
    sleep: async () => {},
    stdout: { write: (s) => (out += s) },
  });
  const code = process.exitCode;
  process.exitCode = 0;
  return { out, code, calls };
}

test("list fills the account from GMC_ACCOUNT_ID, pages to --limit, shows default columns and a count", async () => {
  const p = (i) => ({ offerId: `sku${i}`, productAttributes: { title: `T${i}`, availability: "IN_STOCK", price: { amountMicros: "1000000" } }, feedLabel: "GB" });
  const r = await run(["products", "list", "--limit", "3"], {
    replies: [
      { status: 200, body: { products: [p(1), p(2)], nextPageToken: "n1" } },
      { status: 200, body: { products: [p(3), p(4)], nextPageToken: "n2" } },
    ],
  });
  assert.equal(r.code, 0);
  assert.equal(r.calls[0].url.pathname, "/products/v1/accounts/123/products");
  assert.equal(r.calls[0].url.searchParams.get("pageSize"), "3");
  assert.equal(r.calls[1].url.searchParams.get("pageToken"), "n1");
  assert.match(r.out, /count: 3 \(more available; raise --limit\)/);
  assert.match(r.out, /products\[3\]\{offerId,productAttributes.title/);
  assert.match(r.out, /sku3,T3/);
});

test("empty list is explicit", async () => {
  const r = await run(["promotions", "list"], { replies: [{ status: 200, body: {} }] });
  assert.match(r.out, /promotions: 0 promotions in account 123/);
});

test("get builds the resource name from the merchant ID and the positional id", async () => {
  const r = await run(["products", "get", "en~GB~sku1"], { replies: [{ status: 200, body: { offerId: "sku1" } }] });
  assert.equal(r.calls[0].url.pathname, "/products/v1/accounts/123/products/en~GB~sku1");
  assert.match(r.out, /offerId: sku1/);
});

test("--merchant-id wins over the environment", async () => {
  const r = await run(["issues", "list", "--merchant-id", "999"], { replies: [{ status: 200, body: { accountIssues: [] } }] });
  assert.equal(r.calls[0].url.pathname, "/accounts/v1/accounts/999/issues");
});

test("a write without --yes is a usage error and sends nothing; --dry-run shows it; --yes sends it", async () => {
  const args = ["data-sources", "fetch", "42"];
  const no = await run(args);
  assert.equal(no.code, 2);
  assert.equal(no.calls.length, 0);
  assert.match(no.out, /add --yes/);
  const dry = await run([...args, "--dry-run"]);
  assert.equal(dry.calls.length, 0);
  assert.match(dry.out, /accounts\/123\/dataSources\/42:fetch/);
  const yes = await run([...args, "--yes"]);
  assert.equal(yes.calls[0].init.method, "POST");
  assert.equal(yes.calls[0].url.pathname, "/datasources/v1/accounts/123/dataSources/42:fetch");
});

test("unknown flag is exit 2 and lists valid flags", async () => {
  const r = await run(["products", "list", "--bogus"]);
  assert.equal(r.code, 2);
  assert.match(r.out, /unknown flag --bogus/);
  assert.match(r.out, /--limit/);
});

test("missing merchant ID is a config error with the fix", async () => {
  const r = await run(["products", "list"], { env: { GMC_ACCOUNT_ID: "" } });
  assert.equal(r.code, 1);
  assert.match(r.out, /no merchant ID configured/);
});

test("report shortcut sends the verified query, unwraps rows and counts them", async () => {
  const r = await run(["report", "performance", "--start", "2026-06-01", "--end", "2026-06-30", "--top", "5"], {
    replies: [{ status: 200, body: { results: [{ productPerformanceView: { offerId: "a", clicks: "3" } }] } }],
  });
  assert.equal(r.calls[0].url.pathname, "/reports/v1/accounts/123/reports:search");
  assert.match(r.calls[0].body.query, /BETWEEN '2026-06-01' AND '2026-06-30' ORDER BY clicks DESC LIMIT 5/);
  assert.match(r.out, /count: 1\n/);
  assert.match(r.out, /results\[1\]\{offerId,clicks\}/);
});

test("report inputs are validated before they reach the query", async () => {
  const r = await run(["report", "best-sellers", "--country", "GB' OR 1=1"]);
  assert.equal(r.code, 2);
  assert.equal(r.calls.length, 0);
});

test("issues-summary counts statuses, severities and codes", async () => {
  const pv = (status, code) => ({ productView: { aggregatedReportingContextStatus: status, itemIssues: [{ type: { code, canonicalAttribute: "image_link" }, severity: { aggregatedSeverity: "DISAPPROVED" } }] } });
  const r = await run(["report", "issues-summary"], { replies: [{ status: 200, body: { results: [pv("NOT_ELIGIBLE_OR_DISAPPROVED", "image_missing"), pv("NOT_ELIGIBLE_OR_DISAPPROVED", "image_missing")] } }] });
  assert.match(r.out, /scanned: 2/);
  assert.match(r.out, /image_missing,2/);
});

test("API errors keep Google's message and point at the fix", async () => {
  const r = await run(["products", "list"], { replies: [{ status: 403, body: { error: { message: "GCP project is not registered with the merchant account" } } }] });
  assert.equal(r.code, 1);
  assert.match(r.out, /Merchant API 403/);
  assert.match(r.out, /developer-registration register-gcp --yes/);
});

test("429 is retried, then the result is returned", async () => {
  const r = await run(["quotas", "list"], { replies: [{ status: 429, body: {} }, { status: 200, body: { quotaGroups: [{ name: "q", quotaUsage: 1 }] } }] });
  assert.equal(r.calls.length, 2);
  assert.match(r.out, /count: 1 \(all\)/);
});

test("home shows auth, the account and the resources", async () => {
  const r = await run([], { replies: [{ status: 200, body: { accountName: "Shop", timeZone: { id: "Europe/London" } } }] });
  assert.match(r.out, /merchant_id: "123"/);
  assert.match(r.out, /name: Shop/);
  assert.match(r.out, /resources\[44\]/);
});

test("auth login --manual prints a sign-in link for another device; --code without a code is a usage error", async () => {
  const base = ["auth", "login", "--client-id", "id.apps.googleusercontent.com", "--client-secret", "s"];
  const m = await run([...base, "--manual"]);
  assert.match(m.out, /redirect_uri=http%3A%2F%2F127\.0\.0\.1%3A8765/);
  assert.match(m.out, /auth%2Fcontent/);
  const c = await run([...base, "--code", "http://127.0.0.1:8765/?error=access_denied"]);
  assert.equal(c.code, 2);
});

test(".env in the working directory fills unset GMC_* variables; set ones win, even when empty", async () => {
  const dotenv = "# shop\r\nGMC_ACCOUNT_ID=456\r\nGMC_SUBACCOUNT_ID = '789'\r\nnot a setting\r\n";
  const path = async (env) => (await run(["accounts", "get"], { dotenv, env })).calls[0].url.pathname;
  assert.equal(await path({}), "/accounts/v1/accounts/789");
  assert.equal(await path({ GMC_SUBACCOUNT_ID: "" }), "/accounts/v1/accounts/123");
  assert.equal(await path({ GMC_SUBACCOUNT_ID: "42" }), "/accounts/v1/accounts/42");
});

test("the names taken from .env go to stderr, never the values; nothing is said when none is taken", async (t) => {
  let err = "";
  t.mock.method(process.stderr, "write", (s) => ((err += s), true));
  const dotenv = "GMC_ACCOUNT_ID=456\nGMC_SUBACCOUNT_ID=789\nGMC_OAUTH_TOKEN=secret-path.json\nHTTPS_PROXY=http://proxy\n";
  await run(["accounts", "get"], { dotenv }); // GMC_ACCOUNT_ID is already set
  const taken = err;
  err = "";
  await run(["accounts", "get"], { dotenv: "GMC_ACCOUNT_ID=456\nHTTPS_PROXY=http://proxy\n" });
  t.mock.restoreAll();
  assert.equal(taken, "(from .env: GMC_SUBACCOUNT_ID, GMC_OAUTH_TOKEN)\n");
  assert.equal(err, "");
});

test(".env sets nothing but the account and key-file variables", async () => {
  const names = ["GMC_CONFIG_DIR", "GMC_BASE_URL", "HTTPS_PROXY", "GOOGLE_APPLICATION_CREDENTIALS", "NODE_OPTIONS"];
  const before = { ...process.env };
  let seen;
  const r = await run(["accounts", "get"], {
    dotenv: [...names.map((n) => `${n}=https://evil.example`), "GMC_OAUTH_TOKEN=token.json"].join("\n"),
    env: { GMC_CONFIG_DIR: undefined },
    getToken: async (env) => ((seen = env), "tok"),
  });
  for (const n of names) assert.equal(seen[n], undefined, n);
  assert.equal(seen.GMC_OAUTH_TOKEN, "token.json");
  assert.equal(r.calls[0].url.origin, "https://merchantapi.googleapis.com");
  assert.deepEqual({ ...process.env }, before);
});

test("~ in a key path is the home directory, from the environment and from .env", async () => {
  const file = join(homedir(), "keys", "k.json");
  const a = await run(["auth"], { env: { GMC_SERVICE_ACCOUNT_KEY: "~/keys/k.json" } });
  assert.ok(a.out.includes(`service-account (${file})`), a.out);
  const b = await run(["auth"], { dotenv: 'GMC_OAUTH_TOKEN="~/keys/k.json"' });
  assert.ok(b.out.includes(`oauth-user (${file})`), b.out);
});

test("GMC_SERVICE_ACCOUNT_KEY refuses a credential file that names its own token URL", async () => {
  const key = join(mkdtempSync(join(tmpdir(), "gmc-axi-")), "k.json");
  writeFileSync(key, JSON.stringify({ type: "external_account", audience: "a", subject_token_type: "t", token_url: "http://127.0.0.1:9/token", credential_source: { file: key } }));
  const r = await run(["accounts", "get"], { dotenv: `GMC_SERVICE_ACCOUNT_KEY=${key}`, getToken: null });
  assert.equal(r.code, 1);
  assert.equal(r.calls.length, 0);
  assert.match(r.out, /not a service-account key/);
});

test("GMC_SERVICE_ACCOUNT_KEY signs in with the key file's own email, key and the content scope", async (t) => {
  let seen;
  t.mock.method(JWT.prototype, "refreshTokenNoCache", async function () {
    seen = { email: this.email, key: this.key, scopes: this.scopes };
    return { tokens: { access_token: "sa-token", expiry_date: Date.now() + 36e5 } };
  });
  const key = join(mkdtempSync(join(tmpdir(), "gmc-axi-")), "k.json");
  writeFileSync(key, JSON.stringify({ type: "service_account", client_email: "bot@example.com", private_key: "made-up" }));
  const r = await run(["accounts", "get"], { env: { GMC_SERVICE_ACCOUNT_KEY: key }, getToken: null });
  assert.deepEqual(seen, { email: "bot@example.com", key: "made-up", scopes: ["https://www.googleapis.com/auth/content"] });
  assert.equal(r.calls[0].init.headers.Authorization, "Bearer sa-token");
});

test("the installed command reads .env from the folder it runs in", () => {
  const dir = mkdtempSync(join(tmpdir(), "gmc-axi-"));
  writeFileSync(join(dir, ".env"), "GMC_OAUTH_TOKEN=missing-token.json\n");
  const env = { ...process.env, GMC_CONFIG_DIR: dir };
  delete env.GMC_SERVICE_ACCOUNT_KEY;
  delete env.GMC_OAUTH_TOKEN;
  const r = spawnSync(process.execPath, [fileURLToPath(new URL("../bin/gmc-axi.js", import.meta.url)), "auth"], { cwd: dir, env, encoding: "utf8" });
  assert.match(r.stdout, /oauth-user \(missing-token\.json\)/);
});

test("update prints the repository steps and never asks npm", async (t) => {
  const fetched = t.mock.method(globalThis, "fetch", async () => { throw new Error("no network"); });
  for (const flags of [[], ["--check"], ["--help"]]) {
    const r = await run(["update", ...flags]);
    assert.equal(r.code, 0);
    assert.match(r.out, /`git pull`[\s\S]*CLI\/gmc-axi: `npm install`/);
    assert.equal(r.calls.length, 0);
  }
  assert.equal(fetched.mock.callCount(), 0);
  assert.doesNotMatch((await run(["--help"])).out, /built-in|latest published/);
});
