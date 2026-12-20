// Credentials, token refresh and the `auth login` browser flow, ported from google-ads-cli (same file, same env vars).
import { exec } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { AxiError } from "axi-sdk-js";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/adwords";

export const credentialsPath = (env, flagPath) =>
  flagPath || env.GOOGLE_ADS_CREDENTIALS || join(homedir(), ".config", "google-ads-cli", "credentials.json");

const digits = (id) => (id ? String(id).replace(/-/g, "") : undefined);

function readFile(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new AxiError(`cannot read credentials file ${path}: ${err.message}`, "CONFIG_ERROR", [
      "Fix the JSON, or run `google-ads-axi auth login` to write it again",
    ]);
  }
}

export function saveCredentials(path, creds) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(creds, null, 2) + "\n", "utf8");
}

async function refresh(creds, fetchImpl) {
  let res, data;
  try {
    res = await fetchImpl(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: creds.client_id,
        client_secret: creds.client_secret,
        refresh_token: creds.refresh_token,
        grant_type: "refresh_token",
      }).toString(),
    });
    data = JSON.parse(await res.text());
  } catch (err) {
    throw new AxiError(`could not refresh the access token: ${err.message}`, "NETWORK_ERROR", ["Check the connection and retry"]);
  }
  if (!res.ok) {
    throw new AxiError(`token refresh failed: ${data.error_description || data.error || `HTTP ${res.status}`}`, "AUTH_ERROR", [
      "The refresh token was revoked or expired: run `google-ads-axi auth login` again",
    ]);
  }
  return { access_token: data.access_token, token_expiry: new Date(Date.now() + data.expires_in * 1000).toISOString() };
}

const canRefresh = (c) => !!(c.refresh_token && c.client_id && c.client_secret);
const expired = (c) => !c.access_token || !c.token_expiry || Date.now() >= new Date(c.token_expiry).getTime() - 60_000;

export const MISSING_HELP = (path) => [
  "Run `google-ads-axi auth login --developer-token <t> --client-id <id> --client-secret <s>` (opens a browser once)",
  "Or set GOOGLE_ADS_DEVELOPER_TOKEN with GOOGLE_ADS_REFRESH_TOKEN, GOOGLE_ADS_CLIENT_ID, GOOGLE_ADS_CLIENT_SECRET",
  `Or set GOOGLE_ADS_ACCESS_TOKEN and GOOGLE_ADS_DEVELOPER_TOKEN, or pass --credentials <file> (default ${path})`,
];

// Order: --credentials <file>, GOOGLE_ADS_ACCESS_TOKEN env, GOOGLE_ADS_REFRESH_TOKEN env, the credentials file.
export async function loadCredentials({ env, fetchImpl, path: flagPath }) {
  const path = credentialsPath(env, flagPath);
  let creds;
  let file;
  if (flagPath) [creds, file] = [readFile(flagPath), flagPath];
  else if (env.GOOGLE_ADS_ACCESS_TOKEN && env.GOOGLE_ADS_DEVELOPER_TOKEN) {
    creds = { access_token: env.GOOGLE_ADS_ACCESS_TOKEN, developer_token: env.GOOGLE_ADS_DEVELOPER_TOKEN };
  } else if (env.GOOGLE_ADS_REFRESH_TOKEN && env.GOOGLE_ADS_CLIENT_ID && env.GOOGLE_ADS_CLIENT_SECRET && env.GOOGLE_ADS_DEVELOPER_TOKEN) {
    creds = {
      developer_token: env.GOOGLE_ADS_DEVELOPER_TOKEN,
      refresh_token: env.GOOGLE_ADS_REFRESH_TOKEN,
      client_id: env.GOOGLE_ADS_CLIENT_ID,
      client_secret: env.GOOGLE_ADS_CLIENT_SECRET,
    };
  } else if (existsSync(path)) [creds, file] = [readFile(path), path];
  else throw new AxiError("no Google Ads credentials found", "CONFIG_ERROR", MISSING_HELP(path));

  if (canRefresh(creds) && expired(creds)) {
    Object.assign(creds, await refresh(creds, fetchImpl));
    if (file) saveCredentials(file, creds);
  }
  if (!creds.access_token || !creds.developer_token) {
    throw new AxiError(`credentials are incomplete (need ${creds.developer_token ? "an access or refresh token" : "developer_token"})`, "CONFIG_ERROR", MISSING_HELP(path));
  }
  creds.login_customer_id = digits(env.GOOGLE_ADS_LOGIN_CUSTOMER_ID || creds.login_customer_id);
  return creds;
}

// What the home view and `auth` show: where credentials come from, never their values.
export function describeAuth(env, flagPath) {
  const path = credentialsPath(env, flagPath);
  const login = digits(env.GOOGLE_ADS_LOGIN_CUSTOMER_ID);
  if (!flagPath && env.GOOGLE_ADS_ACCESS_TOKEN && env.GOOGLE_ADS_DEVELOPER_TOKEN) {
    return { source: "env GOOGLE_ADS_ACCESS_TOKEN (no refresh; expires about an hour after it was issued)", login_customer_id: login ?? "none" };
  }
  if (!flagPath && env.GOOGLE_ADS_REFRESH_TOKEN && env.GOOGLE_ADS_CLIENT_ID && env.GOOGLE_ADS_CLIENT_SECRET && env.GOOGLE_ADS_DEVELOPER_TOKEN) {
    return { source: "env GOOGLE_ADS_REFRESH_TOKEN (auto-refresh)", login_customer_id: login ?? "none" };
  }
  if (!existsSync(path)) return { source: "missing", expected_file: path };
  let c;
  try {
    c = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { source: `${path} (unreadable JSON)` };
  }
  return {
    source: path,
    developer_token: c.developer_token ? "set" : "missing",
    refresh: canRefresh(c) ? "yes (auto-refresh)" : "no",
    login_customer_id: login ?? digits(c.login_customer_id) ?? "none",
  };
}

// ---- auth login ----------------------------------------------------------------------------------------------------

function openBrowser(url) {
  const cmd = process.platform === "darwin" ? `open "${url}"` : process.platform === "win32" ? `start "" "${url}"` : `xdg-open "${url}"`;
  exec(cmd, () => {});
}

const escapeHtml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export async function login({ env, fetchImpl, flags }) {
  const path = credentialsPath(env, flags.credentials);
  let existing = {};
  if (existsSync(path)) {
    try {
      existing = JSON.parse(readFileSync(path, "utf8"));
    } catch {}
  }
  const developerToken = flags["developer-token"] || env.GOOGLE_ADS_DEVELOPER_TOKEN || existing.developer_token;
  const clientId = flags["client-id"] || env.GOOGLE_ADS_CLIENT_ID || existing.client_id;
  const clientSecret = flags["client-secret"] || env.GOOGLE_ADS_CLIENT_SECRET || existing.client_secret;
  const missing = [!developerToken && "--developer-token", !clientId && "--client-id", !clientSecret && "--client-secret"].filter(Boolean);
  if (missing.length) {
    throw new AxiError(`missing ${missing.join(", ")}`, "VALIDATION_ERROR", [
      `Pass them as flags, set GOOGLE_ADS_DEVELOPER_TOKEN / GOOGLE_ADS_CLIENT_ID / GOOGLE_ADS_CLIENT_SECRET, or keep them in ${path}`,
      "Developer token: https://ads.google.com/aw/apicenter (manager account). OAuth client (Desktop app): https://console.cloud.google.com/apis/credentials",
    ]);
  }
  const port = Number(flags.port ?? 0);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new AxiError("--port must be 0-65535", "VALIDATION_ERROR", ["0 picks a free port"]);
  let tokens;
  if (flags.manual || flags.code) {
    const step = await manualStep({ clientId, clientSecret, flags, fetchImpl });
    if (step.url) return { step: "1 of 2: open this link on any device and sign in", url: step.url, help: ["The browser then fails to open 127.0.0.1: that is expected. Copy the URL from its address bar and run `google-ads-axi auth login --code \"<that url>\"`"] };
    tokens = step.tokens;
  } else tokens = await authorize(clientId, clientSecret, { port, browser: !flags["no-browser"], fetchImpl });
  const creds = {
    ...existing,
    developer_token: developerToken,
    client_id: clientId,
    client_secret: clientSecret,
    ...tokens,
    ...(flags["login-customer-id"] ? { login_customer_id: digits(flags["login-customer-id"]) } : {}),
  };
  saveCredentials(path, creds);
  return { auth: "logged in", saved: path, login_customer_id: creds.login_customer_id ?? "none", help: ["Run `google-ads-axi customers` to list the accounts this login can read"] };
}

const MANUAL_REDIRECT = "http://127.0.0.1:8765";

const authUrl = (clientId, redirectUri) =>
  "https://accounts.google.com/o/oauth2/v2/auth" +
  `?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}` +
  `&response_type=code&scope=${encodeURIComponent(SCOPE)}&access_type=offline&prompt=consent`;

async function exchange({ clientId, clientSecret, code, redirectUri, fetchImpl }) {
  const tokenRes = await fetchImpl(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: "authorization_code" }).toString(),
  });
  const data = JSON.parse(await tokenRes.text());
  if (!tokenRes.ok) {
    const msg = data.error_description || data.error || `HTTP ${tokenRes.status}`;
    throw new AxiError(`token exchange failed: ${msg}`, "AUTH_ERROR", ["Check the client id and secret, then retry"]);
  }
  return { access_token: data.access_token, refresh_token: data.refresh_token, token_expiry: new Date(Date.now() + data.expires_in * 1000).toISOString() };
}

// Two-step sign-in for a machine without a browser: --manual prints the link; after signing in on any device the
// browser fails to load 127.0.0.1 (expected) and --code takes the URL from its address bar.
async function manualStep({ clientId, clientSecret, flags, fetchImpl }) {
  if (flags.manual) return { url: authUrl(clientId, MANUAL_REDIRECT) };
  const pasted = String(flags.code);
  const isUrl = /^https?:/.test(pasted);
  const code = isUrl ? new URL(pasted).searchParams.get("code") : pasted;
  if (!code) throw new AxiError("no authorization code in --code", "VALIDATION_ERROR", ["Paste the whole URL from the address bar after signing in"]);
  return { tokens: await exchange({ clientId, clientSecret, code, redirectUri: isUrl ? new URL(pasted).origin : MANUAL_REDIRECT, fetchImpl }) };
}

function authorize(clientId, clientSecret, { port, browser, fetchImpl }) {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (fn) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      server.close(() => {});
      fn();
    };
    const page = (res, title, body = "You can close this tab.") => {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(`<html><body><h2>${title}</h2><p>${escapeHtml(body)}</p></body></html>`);
    };
    const server = createServer(async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (!url.searchParams.has("code") && !url.searchParams.has("error")) {
        res.writeHead(404);
        return res.end();
      }
      try {
        const error = url.searchParams.get("error");
        if (error) {
          page(res, "Authorization denied.");
          return finish(() => reject(new AxiError(`authorization denied: ${error}`, "AUTH_ERROR", ["Run `google-ads-axi auth login` again and approve access"])));
        }
        const tokens = await exchange({ clientId, clientSecret, code: url.searchParams.get("code"), redirectUri: `http://127.0.0.1:${server.address().port}`, fetchImpl }).catch((err) => {
          page(res, "Token exchange failed.", err.message);
          throw err;
        });
        page(res, "Authorization successful!");
        finish(() => resolve(tokens));
      } catch (err) {
        try {
          res.writeHead(500);
          res.end("Internal error");
        } catch {}
        finish(() => reject(err));
      }
    });
    server.on("error", (err) => finish(() => reject(new AxiError(`cannot listen on port ${port}: ${err.message}`, "AUTH_ERROR", ["Pass --port 0 to pick a free port"]))));
    server.listen(port, "127.0.0.1", () => {
      const url = authUrl(clientId, `http://127.0.0.1:${server.address().port}`);
      process.stderr.write(browser ? `Opening the browser for authorization. If it does not open, visit:\n${url}\n` : `Open this URL in a browser:\n${url}\n`);
      if (browser) openBrowser(url);
    });
    const timer = setTimeout(() => finish(() => reject(new AxiError("authorization timed out after 120 seconds", "AUTH_ERROR", ["Run `google-ads-axi auth login` again"]))), 120_000);
  });
}
