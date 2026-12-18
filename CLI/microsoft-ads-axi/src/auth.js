// Credentials: same file, fields and refresh as microsoft-ads-cli, so an existing `auth login` keeps working.
// Sources, first match wins: --credentials <path> / MICROSOFT_ADS_CREDENTIALS, then the MICROSOFT_ADS_ACCESS_TOKEN +
// MICROSOFT_ADS_DEVELOPER_TOKEN env pair (no refresh), then ~/.config/microsoft-ads-cli/credentials.json.
import { exec } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { AxiError } from "axi-sdk-js";

const BIN = "microsoft-ads-axi";
export const DEFAULT_PATH = join(homedir(), ".config", "microsoft-ads-cli", "credentials.json");
export const OAUTH_SCOPE = "https://ads.microsoft.com/msads.manage offline_access";
// Google-federated Microsoft Advertising users sign in with Google; the token only proves identity and Microsoft
// authorizes the call itself (requests then carry `IdentityProvider: Google`).
const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_SCOPE = "openid email profile";
export const LOGIN_HINT = `Run \`${BIN} auth login --developer-token <token> --client-id <entra-app-id>\` (add \`--identity-provider google --client-secret <secret>\` for a Google sign-in)`;

export const isGoogle = (creds) => (creds.identity_provider || "").toLowerCase() === "google";
const tokenEndpoint = (tenant) => `https://login.microsoftonline.com/${tenant || "common"}/oauth2/v2.0/token`;

export function saveCredentials(path, creds) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(creds, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
}

export function explicitPath(flags, env) {
  return flags.credentials || env.MICROSOFT_ADS_CREDENTIALS || undefined;
}

function readFile(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new AxiError(`could not read credentials at ${path}: ${err.message}`, "AUTH_REQUIRED", [LOGIN_HINT]);
  }
}

/** Where credentials would come from, without network or secrets: for the home view and `auth status`. */
export function locate({ flags = {}, env }) {
  const path = explicitPath(flags, env);
  if (path) return existsSync(path) ? { source: path, creds: readFile(path), path } : { source: null, missing: path };
  if (env.MICROSOFT_ADS_ACCESS_TOKEN && env.MICROSOFT_ADS_DEVELOPER_TOKEN) {
    return {
      source: "env (MICROSOFT_ADS_ACCESS_TOKEN)",
      creds: {
        access_token: env.MICROSOFT_ADS_ACCESS_TOKEN,
        developer_token: env.MICROSOFT_ADS_DEVELOPER_TOKEN,
        customer_id: env.MICROSOFT_ADS_CUSTOMER_ID,
        account_id: env.MICROSOFT_ADS_ACCOUNT_ID,
        identity_provider: env.MICROSOFT_ADS_IDENTITY_PROVIDER,
      },
    };
  }
  return existsSync(DEFAULT_PATH) ? { source: DEFAULT_PATH, creds: readFile(DEFAULT_PATH), path: DEFAULT_PATH } : { source: null, missing: DEFAULT_PATH };
}

const expired = (c) => !c.access_token || !c.token_expiry || Date.now() >= new Date(c.token_expiry).getTime() - 60_000;
const canRefresh = (c) => !!(c.refresh_token && c.client_id);

export function describe(found) {
  if (!found.source) return { status: `missing (no credentials at ${found.missing})` };
  const c = found.creds;
  const out = { source: found.source, identity_provider: c.identity_provider || "microsoft" };
  out.developer_token = c.developer_token ? "set" : "missing";
  if (!c.token_expiry) out.token = c.access_token ? "set (no expiry recorded)" : "missing";
  else if (!expired(c)) out.token = `valid until ${c.token_expiry}`;
  else out.token = canRefresh(c) ? "expired; refreshes on the next call" : "expired; no refresh token";
  if (c.customer_id) out.default_customer_id = c.customer_id;
  if (c.account_id) out.default_account_id = c.account_id;
  return out;
}

async function refresh(creds, fetchImpl) {
  const google = isGoogle(creds);
  const params = new URLSearchParams({ client_id: creds.client_id, refresh_token: creds.refresh_token, grant_type: "refresh_token" });
  if (!google) params.set("scope", OAUTH_SCOPE);
  if (creds.client_secret) params.set("client_secret", creds.client_secret);
  let res;
  try {
    res = await fetchImpl(google ? GOOGLE_TOKEN_URL : tokenEndpoint(creds.tenant), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params,
    });
  } catch (err) {
    throw new AxiError(`could not reach the token endpoint: ${err.message}`, "NETWORK_ERROR", ["Check the connection and retry"]);
  }
  let data = {};
  try {
    data = JSON.parse(await res.text());
  } catch {}
  if (!res.ok) {
    throw new AxiError(`token refresh failed: ${data.error_description || data.error || `HTTP ${res.status}`}`, "AUTH_EXPIRED", [
      "The saved refresh token no longer works (revoked, expired or another client ID)",
      LOGIN_HINT,
    ]);
  }
  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    token_expiry: new Date(Date.now() + Number(data.expires_in) * 1000).toISOString(),
  };
}

/** Usable credentials with a fresh access token; refreshes and saves back to the file it came from. */
export async function loadCredentials({ flags = {}, env, fetchImpl }) {
  const found = locate({ flags, env });
  if (!found.source) {
    throw new AxiError(`no Microsoft Advertising credentials (looked for ${found.missing})`, "AUTH_REQUIRED", [
      LOGIN_HINT,
      "Or set MICROSOFT_ADS_ACCESS_TOKEN and MICROSOFT_ADS_DEVELOPER_TOKEN, or pass --credentials <path>",
    ]);
  }
  const creds = found.creds;
  if (found.path && expired(creds)) {
    if (!canRefresh(creds)) {
      throw new AxiError("the saved access token has expired and there is no refresh token", "AUTH_EXPIRED", [LOGIN_HINT]);
    }
    const r = await refresh(creds, fetchImpl);
    creds.access_token = r.access_token;
    if (r.refresh_token) creds.refresh_token = r.refresh_token;
    creds.token_expiry = r.token_expiry;
    saveCredentials(found.path, creds);
  }
  if (!creds.access_token || !creds.developer_token) {
    throw new AxiError(`credentials in ${found.source} lack ${!creds.developer_token ? "developer_token" : "access_token"}`, "AUTH_REQUIRED", [LOGIN_HINT]);
  }
  return creds;
}

// ---- auth login: browser OAuth2 authorization-code flow on a localhost redirect ------------------------------------

function openBrowser(url) {
  const cmd = process.platform === "darwin" ? `open "${url}"` : process.platform === "win32" ? `start "" "${url}"` : `xdg-open "${url}"`;
  exec(cmd, () => {});
}

const escapeHtml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export async function login(opts, { flags = {}, env, fetchImpl }) {
  const path = explicitPath(flags, env) || DEFAULT_PATH;
  let existing = {};
  if (existsSync(path)) {
    try {
      existing = JSON.parse(readFileSync(path, "utf8"));
    } catch {}
  }
  const developerToken = opts["developer-token"] || existing.developer_token;
  const clientId = opts["client-id"] || existing.client_id;
  const clientSecret = opts["client-secret"] || existing.client_secret;
  const tenant = opts.tenant || existing.tenant || "common";
  const provider = String(opts["identity-provider"] || existing.identity_provider || "microsoft").toLowerCase();
  if (provider !== "microsoft" && provider !== "google") {
    throw new AxiError(`--identity-provider must be microsoft or google`, "VALIDATION_ERROR", [`got \`${provider}\``]);
  }
  const missing = [];
  if (!developerToken) missing.push("--developer-token");
  if (!clientId) missing.push("--client-id");
  if (provider === "google" && !clientSecret) missing.push("--client-secret (Google OAuth clients need it)");
  if (missing.length) {
    throw new AxiError(`missing ${missing.join(", ")}`, "VALIDATION_ERROR", [
      `Usage: ${BIN} auth login --developer-token <token> --client-id <id> [--client-secret <secret>] [--identity-provider microsoft|google]`,
      "Developer token: https://developers.ads.microsoft.com/Account; client ID: an Entra app registration with a Mobile and desktop redirect URI http://localhost",
    ]);
  }
  const tokens = await authorize({ clientId, clientSecret, tenant, google: provider === "google", port: Number(opts.port ?? 0), browser: !opts["no-browser"], fetchImpl });
  const creds = {
    ...existing,
    developer_token: developerToken,
    client_id: clientId,
    ...(clientSecret ? { client_secret: clientSecret } : {}),
    identity_provider: provider,
    tenant,
    ...(opts["customer-id"] ? { customer_id: opts["customer-id"] } : {}),
    ...(opts["account-id"] ? { account_id: opts["account-id"] } : {}),
    ...tokens,
  };
  saveCredentials(path, creds);
  return path;
}

function authorize({ clientId, clientSecret, tenant, google, port, browser, fetchImpl }) {
  return new Promise((resolve, reject) => {
    let done = false;
    let timer;
    const finish = (fn) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      server.close(() => {});
      fn();
    };
    const page = (res, title, body = "") => {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(`<html><body><h2>${title}</h2><p>${escapeHtml(body)}</p><p>You can close this tab.</p></body></html>`);
    };
    const server = createServer(async (req, res) => {
      const url = new URL(req.url, "http://localhost");
      if (!url.searchParams.has("code") && !url.searchParams.has("error")) {
        res.writeHead(404);
        res.end();
        return;
      }
      try {
        const error = url.searchParams.get("error");
        if (error) {
          const desc = url.searchParams.get("error_description") || "";
          page(res, "Authorization denied.", desc);
          finish(() => reject(new AxiError(`authorization denied: ${error} ${desc}`.trim(), "AUTH_REQUIRED", ["Retry and approve the consent screen"])));
          return;
        }
        const redirectUri = `http://localhost:${server.address().port}`;
        const params = new URLSearchParams({ code: url.searchParams.get("code"), client_id: clientId, redirect_uri: redirectUri, grant_type: "authorization_code" });
        if (!google) params.set("scope", OAUTH_SCOPE);
        if (clientSecret) params.set("client_secret", clientSecret);
        const tokenRes = await fetchImpl(google ? GOOGLE_TOKEN_URL : tokenEndpoint(tenant), {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: params,
        });
        const data = await tokenRes.json();
        if (!tokenRes.ok) {
          const msg = data.error_description || data.error || `HTTP ${tokenRes.status}`;
          page(res, "Token exchange failed.", msg);
          finish(() => reject(new AxiError(`token exchange failed: ${msg}`, "AUTH_REQUIRED", ["Check the client ID, secret and redirect URI http://localhost"])));
          return;
        }
        page(res, "Authorization successful!");
        finish(() =>
          resolve({
            access_token: data.access_token,
            refresh_token: data.refresh_token,
            token_expiry: new Date(Date.now() + Number(data.expires_in) * 1000).toISOString(),
          }),
        );
      } catch (err) {
        try {
          res.writeHead(500);
          res.end("Internal error");
        } catch {}
        finish(() => reject(err));
      }
    });
    server.listen(port, "127.0.0.1", () => {
      const redirectUri = encodeURIComponent(`http://localhost:${server.address().port}`);
      const authUrl = google
        ? `${GOOGLE_AUTH_URL}?client_id=${encodeURIComponent(clientId)}&redirect_uri=${redirectUri}&response_type=code&scope=${encodeURIComponent(GOOGLE_SCOPE)}&access_type=offline&prompt=consent`
        : `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${redirectUri}&response_type=code&response_mode=query&scope=${encodeURIComponent(OAUTH_SCOPE)}&prompt=select_account`;
      process.stderr.write(`${browser ? "Opening the browser for authorization. If it does not open, visit" : "Open this URL in a browser"}:\n${authUrl}\n`);
      if (browser) openBrowser(authUrl);
    });
    timer = setTimeout(() => finish(() => reject(new AxiError("authorization timed out after 180 seconds", "AUTH_REQUIRED", ["Run the login again and finish it in the browser within 3 minutes"]))), 180_000);
  });
}
