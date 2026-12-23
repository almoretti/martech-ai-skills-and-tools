// Google sign-in: where credentials come from, and `auth login`.
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AxiError } from "axi-sdk-js";
import { BIN, noMore, parseArgs } from "./args.js";

const SCOPE = "https://www.googleapis.com/auth/tagmanager.readonly";
const EDIT_SCOPE = "https://www.googleapis.com/auth/tagmanager.edit.containers"; // drafts and environments
const VERSIONS_SCOPE = "https://www.googleapis.com/auth/tagmanager.edit.containerversions"; // saves versions; publishing has a scope of its own, never asked for
const SCOPES = { read: [SCOPE], edit: [SCOPE, EDIT_SCOPE], staging: [SCOPE, EDIT_SCOPE, VERSIONS_SCOPE] };
const MANUAL_REDIRECT = "http://127.0.0.1:8765";
const CONFIG_PATH = (env) => join(env.GTM_CONFIG_DIR || join(homedir(), ".config", "gtm-axi"), "credentials.json");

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

export function authSource(env) {
  if (env.GTM_SERVICE_ACCOUNT_KEY) return { kind: "service-account", file: env.GTM_SERVICE_ACCOUNT_KEY };
  if (env.GTM_OAUTH_TOKEN) return { kind: "oauth-user", file: env.GTM_OAUTH_TOKEN };
  if (savedConfig(env).refresh_token) return { kind: "oauth-user", file: CONFIG_PATH(env) };
  return { kind: "adc" };
}

// What the sign-in may do, as far as it can be told here: a saved login names its scopes, other credentials do not.
export function signInAccess(env) {
  const { kind, file } = authSource(env);
  if (kind !== "oauth-user") return "unknown";
  let scopes;
  try {
    ({ scopes } = JSON.parse(readFileSync(file, "utf8")));
  } catch {} // googleHeaders reports a file it cannot read
  return !Array.isArray(scopes) ? "unknown" : accessOf(scopes);
}
const accessOf = (scopes) => ["staging", "edit"].find((access) => SCOPES[access].every((s) => s === SCOPE || scopes.includes(s))) ?? "read-only";

// What this sign-in lacks for a write that takes `needed` (edit or staging), and the login that gives it.
export function lacking(env, needed) {
  const access = signInAccess(env);
  if (access !== "read-only" && !(access === "edit" && needed === "staging")) return undefined;
  return { problem: access === "edit" ? "this sign-in cannot save versions" : "this sign-in is read-only", login: `${BIN} auth login --${needed === "staging" ? "staging" : "write"}` };
}

export function requireAccess(env, needed) {
  const lack = lacking(env, needed);
  if (!lack) return;
  throw new AxiError(`${lack.problem}: nothing was sent`, "AUTH_ERROR", [
    `Run \`${lack.login}\` (a person at a browser does this)`,
    ...(env.GTM_OAUTH_TOKEN ? ["GTM_OAUTH_TOKEN comes before the saved login: unset it, or point it at a file with the scope"] : []),
  ]);
}

// The headers Google's library would send: the bearer token, and x-goog-user-project when the credentials name a quota
// project (gcloud's user credentials do, and Google APIs refuse them without it).
export async function googleHeaders(env, access = "read") {
  const { GoogleAuth, UserRefreshClient } = await import("google-auth-library");
  const src = authSource(env);
  const scopes = SCOPES[access];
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
      "or set GTM_SERVICE_ACCOUNT_KEY=<service-account.json> (give its email Read access to the container)",
    ]);
  }
}

async function login(env, flags) {
  const saved = savedConfig(env);
  const clientId = flags["client-id"] || env.GTM_CLIENT_ID || saved.client_id;
  const clientSecret = flags["client-secret"] || env.GTM_CLIENT_SECRET || saved.client_secret;
  if (!clientId || !clientSecret) {
    throw new AxiError("--client-id and --client-secret (or GTM_CLIENT_ID and GTM_CLIENT_SECRET) are required", "VALIDATION_ERROR", [
      "Create them: Google Cloud Console → APIs & Services → Credentials → OAuth client ID → Desktop app; enable the Tag Manager API in the same project",
    ]);
  }
  const { OAuth2Client } = await import("google-auth-library");
  const level = flags.staging ? "staging" : flags.write ? "write" : undefined;
  const scope = SCOPES[level === "write" ? "edit" : (level ?? "read")];
  // Two-step sign-in for machines without a browser: --manual prints the link; after signing in elsewhere the
  // browser fails to load 127.0.0.1 (expected), and --code takes the URL from its address bar.
  if (flags.manual || flags.code) {
    const client = new OAuth2Client(clientId, clientSecret, MANUAL_REDIRECT);
    if (flags.manual) {
      // nothing is saved before step 2, so it needs the client again unless it finds the same one without the flags
      const repeat = clientId !== (env.GTM_CLIENT_ID || saved.client_id) || clientSecret !== (env.GTM_CLIENT_SECRET || saved.client_secret);
      return {
        step: "1 of 2: open this link on any device and sign in",
        url: client.generateAuthUrl({ access_type: "offline", prompt: "consent", scope }),
        help: [`The browser then fails to open 127.0.0.1: that is expected. Copy the URL from its address bar and run \`${BIN} auth login${level ? ` --${level}` : ""}${repeat ? " --client-id <id> --client-secret <secret>" : ""} --code "<that url>"\``, ...(repeat ? ["Repeat both client flags with the values used here (nothing is saved yet), unless GTM_CLIENT_ID and GTM_CLIENT_SECRET are set to them"] : [])],
      };
    }
    const code = /^https?:/.test(flags.code) ? new URL(flags.code).searchParams.get("code") : flags.code;
    if (!code) throw new AxiError("no code found in --code", "VALIDATION_ERROR", ["Paste the whole URL from the address bar after signing in"]);
    return saveLogin(env, clientId, clientSecret, (await client.getToken(code)).tokens, scope);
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
  return saveLogin(env, clientId, clientSecret, (await client.getToken(code)).tokens, scope);
}

function saveLogin(env, clientId, clientSecret, tokens, asked) {
  if (!tokens.refresh_token) throw new AxiError("Google returned no refresh token", "AUTH_ERROR", ["Remove the app's access at https://myaccount.google.com/permissions and log in again"]);
  const scopes = tokens.scope?.split(" ") ?? asked; // Google's page lets people untick one
  const missing = asked.find((s) => s !== SCOPE && !scopes.includes(s));
  if (missing) throw new AxiError(`Google did not grant the ${missing === EDIT_SCOPE ? "edit" : "versions"} scope: nothing was saved`, "AUTH_ERROR", [`Run \`${BIN} auth login --${asked.includes(VERSIONS_SCOPE) ? "staging" : "write"}\` again and leave every box ticked`]);
  const file = CONFIG_PATH(env);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, JSON.stringify({ type: "authorized_user", client_id: clientId, client_secret: clientSecret, refresh_token: tokens.refresh_token, scopes }, null, 2), { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {}
  return { login: "saved", file, scope: { staging: "read, edit drafts and environments, and save versions (never publish to Live)", edit: "read, and edit drafts and environments (never publish to Live)" }[accessOf(scopes)] ?? "read-only", help: [`Run \`${BIN}\` to see your accounts`] };
}

export const signIn = (env) => {
  const src = authSource(env);
  return `${src.kind}${src.file ? ` (${src.file})` : ""}`;
};

export async function auth(ctx, args) {
  const [sub, ...rest] = args;
  if (sub === "login") {
    const { flags, positional } = parseArgs(rest, { "client-id": "string", "client-secret": "string", manual: "boolean", code: "string", write: "boolean", staging: "boolean", json: "boolean" }, "auth login");
    noMore(positional, "auth login");
    return { view: await login(ctx.env, flags) };
  }
  if (!sub || sub === "status" || sub === "--json") {
    // not called `auth`: the output step hides whatever stands under that name
    return { view: { sign_in: signIn(ctx.env), access: signInAccess(ctx.env), default_container: ctx.env.GTM_CONTAINER ?? "none (set GTM_CONTAINER to leave the container argument out)" } };
  }
  throw new AxiError(`unknown auth command \`${sub}\``, "VALIDATION_ERROR", [`Run \`${BIN} auth status\` or \`${BIN} auth --help\``]);
}
