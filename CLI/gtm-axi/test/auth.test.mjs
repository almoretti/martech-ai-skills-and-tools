// `auth login` with a random state and PKCE, against a mocked Google: no credentials or network needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OAuth2Client } from "google-auth-library";
import { main } from "../src/cli.js";
import { landing, signInLink } from "./sign-in.mjs";

const MINUTE = 60_000;
function setUp(t) {
  const dir = mkdtempSync(join(tmpdir(), "gtm-axi-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const google = { asked: [] };
  t.mock.method(OAuth2Client.prototype, "getToken", async (o) => (google.asked.push(o), { tokens: { refresh_token: "r", scope: "https://www.googleapis.com/auth/tagmanager.readonly" } }));
  const login = async (flags, at = 0) => {
    let out = "";
    process.exitCode = 0;
    await main({ argv: ["auth", "login", ...flags], env: { GTM_CONFIG_DIR: dir, GTM_CLIENT_ID: "i", GTM_CLIENT_SECRET: "s" }, now: () => at, stdout: { write: (s) => (out += s) } });
    const code = process.exitCode;
    process.exitCode = 0;
    return { out, code };
  };
  return { dir, google, login, pending: join(dir, "pending-login.json"), saved: join(dir, "credentials.json") };
}
const challengeOf = (verifier) => createHash("sha256").update(verifier).digest("base64url");

test("--manual and --code: a new state and PKCE challenge each time, kept for the second run in a file of mode 0600", async (t) => {
  const { google, login, pending, saved } = setUp(t);
  const [first, second] = [await login(["--manual"]), await login(["--manual"])];
  const [a, b] = [first, second].map((r) => signInLink(r).searchParams);
  for (const key of ["state", "code_challenge"]) assert.ok(a.get(key).length >= 43 && a.get(key) !== b.get(key), key);
  assert.equal(b.get("code_challenge_method"), "S256");
  if (process.platform !== "win32") assert.equal(statSync(pending).mode & 0o777, 0o600);
  const { verifier, ...kept } = JSON.parse(readFileSync(pending, "utf8"));
  assert.deepEqual(Object.keys(kept).sort(), ["started", "state"]);
  assert.ok(!second.out.includes(verifier));

  // the address of the first link, and one of somebody else's
  for (const url of [landing(first), "http://127.0.0.1:8765/?code=theirs&state=theirs"]) {
    const r = await login(["--code", url]);
    assert.equal(r.code, 1);
    assert.match(r.out, /ignored/);
  }
  assert.deepEqual([google.asked, existsSync(saved)], [[], false]);

  assert.equal((await login(["--code", landing(second)], 14 * MINUTE)).code, 0);
  assert.equal(google.asked[0].code, "c");
  assert.equal(challengeOf(google.asked[0].codeVerifier), b.get("code_challenge"));
  assert.deepEqual([existsSync(saved), existsSync(pending)], [true, false]);
  assert.match((await login(["--code", landing(second)])).out, /no sign-in is waiting/);
  assert.equal(google.asked.length, 1);
});

test("--code: too late, without a state, or refused by the person is no sign-in, and leaves nothing behind", async (t) => {
  const { google, login, pending, saved } = setUp(t);
  const manual = await login(["--manual"], 1000);
  for (const bare of ["c", "http://127.0.0.1:8765/?code=c"]) assert.equal((await login(["--code", bare], 1000)).code, 2);
  assert.ok(existsSync(pending));
  assert.match((await login(["--code", landing(manual)], 1000 + 15 * MINUTE)).out, /last 15 minutes/);
  assert.ok(!existsSync(pending));
  const refused = await login(["--code", landing(await login(["--manual"]), "error=access_denied")]);
  assert.equal(refused.code, 1);
  assert.match(refused.out, /access_denied/);
  assert.deepEqual([google.asked, existsSync(pending), existsSync(saved)], [[], false, false]);
});

test("in the browser: callbacks with another state or none are ignored, Google's own is taken", async (t) => {
  const { google, login } = setUp(t);
  const opened = new Promise((resolve) => t.mock.method(childProcess, "exec", (command) => resolve(new URL(command.match(/https:[^"]+/)[0]))));
  syncBuiltinESMExports();
  t.after(() => (t.mock.restoreAll(), syncBuiltinESMExports()));
  t.mock.method(process.stderr, "write", () => true);
  const done = login([]);
  const asked = (await opened).searchParams;
  const call = (query) => fetch(`${asked.get("redirect_uri")}/${query}`);
  for (const query of ["", "?code=theirs", "?error=access_denied", "?code=theirs&state=theirs", "/"]) assert.equal((await call(query)).status, 404, query);
  assert.deepEqual(google.asked, []);
  assert.equal((await call(`?code=c&state=${asked.get("state")}`)).status, 200);
  assert.equal((await done).code, 0);
  assert.equal(google.asked[0].code, "c");
  assert.equal(challengeOf(google.asked[0].codeVerifier), asked.get("code_challenge"));
});

test("a credentials file that cannot be read or parsed is named without a word of what is in it", async (t) => {
  const { dir, saved } = setUp(t);
  const file = join(dir, "broken.json");
  writeFileSync(file, "hushhush");
  const before = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  t.after(() => (before === undefined ? delete process.env.GOOGLE_APPLICATION_CREDENTIALS : (process.env.GOOGLE_APPLICATION_CREDENTIALS = before)));
  const accounts = async (env) => {
    let out = "";
    await main({ argv: ["accounts"], env: { GTM_CONFIG_DIR: dir, ...env }, fetchImpl: () => assert.fail("sent"), stdout: { write: (s) => (out += s) } });
    assert.equal(process.exitCode, 1);
    process.exitCode = 0;
    return out;
  };
  process.env.GOOGLE_APPLICATION_CREDENTIALS = file;
  for (const env of [{ GTM_OAUTH_TOKEN: file }, {}]) {
    const out = await accounts(env);
    assert.match(out, /not valid JSON/);
    assert.doesNotMatch(out, /hush/);
  }
  // a sign-in command's saved answer: the library quotes all of it
  const [answer, external] = [join(dir, "answer.json"), join(dir, "external.json")];
  writeFileSync(answer, "hushhush");
  writeFileSync(external, JSON.stringify({ type: "external_account", audience: "//iam.googleapis.com/x", subject_token_type: "urn:ietf:params:oauth:token-type:saml2", token_url: "https://sts.googleapis.com/v1/token", credential_source: { executable: { command: "none", output_file: answer } } }));
  process.env.GOOGLE_APPLICATION_CREDENTIALS = external;
  process.env.GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES = "1";
  t.after(() => delete process.env.GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES);
  const quoted = await accounts({});
  assert.match(quoted, /sign-in command/);
  assert.doesNotMatch(quoted, /hush/);
  assert.match(await accounts({ GTM_OAUTH_TOKEN: join(dir, "none.json") }), /none\.json\): ENOENT"/);
  mkdirSync(saved);
  assert.match(await accounts({}), /credentials\.json: EISDIR"/);
});

test("in the browser: a port that cannot be opened is an error of the command", async (t) => {
  const { login } = setUp(t);
  t.mock.method(Server.prototype, "listen", function () {
    setImmediate(() => this.emit("error", Object.assign(new Error("listen EMFILE"), { code: "EMFILE" })));
    return this;
  });
  const r = await login(["--json"]);
  assert.equal(r.code, 1);
  assert.match(JSON.parse(r.out).error, /EMFILE/);
});
