// Requests to the Tag Manager API v2: pacing, retries, and what each refusal means.
import { AxiError } from "axi-sdk-js";
import { BIN } from "./args.js";

const API = "https://tagmanager.googleapis.com/tagmanager/v2";
const SPACING = 4000; // ms: Google allows 0.25 requests a second per Cloud project, counted over 100 seconds
const MAX_WAIT = 64; // seconds; a longer Retry-After is not worth holding the caller for
const QUOTA_WAITS = [8, 16, 32, 64]; // together longer than the 100 seconds the quota is counted over
const SERVER_WAITS = [1, 2, 4, 8];
const RATE_REASONS = new Set(["ratelimitexceeded", "userratelimitexceeded", "quotaexceeded", "resourceexhausted"]);

async function pace(ctx) {
  const now = ctx.now();
  const at = Math.max(now, ctx.nextRequestAt ?? 0);
  ctx.nextRequestAt = at + SPACING;
  if (at > now) await ctx.sleep(at - now);
}

// Google sends a used-up quota as 403, like a refusal: only the reason tells them apart. Older errors carry it in
// errors[], newer ones in details[] and status.
function refusal(status, error = {}) {
  const reasons = [...(error.errors ?? []), ...(error.details ?? [])].map((e) => e.reason).concat(error.status).filter(Boolean).map((r) => String(r).replaceAll("_", "").toLowerCase());
  const daily = reasons.includes("dailylimitexceeded") || (reasons.some((r) => RATE_REASONS.has(r)) && /\bper day\b|\bdaily\b/i.test(error.message ?? ""));
  return {
    daily,
    quota: daily || status === 429 || (status === 403 && reasons.some((r) => RATE_REASONS.has(r))),
    disabled: reasons.some((r) => r === "accessnotconfigured" || r === "servicedisabled"),
  };
}

// Every write there is. Publishing, set_latest and reauthorize are not among them, nor is deleting anything but a tag,
// trigger, variable or template of a draft; no path that is not listed is sent.
const CONTAINER = "accounts/\\d+/containers/\\d+";
const WRITES = [
  ["POST", "/workspaces"],
  ["PUT", "/workspaces/\\d+"],
  ["POST", "/workspaces/\\d+:sync"],
  ["POST", "/workspaces/\\d+/(?:tags|triggers|variables|built_in_variables)"],
  ["PUT", "/workspaces/\\d+/(?:tags|triggers|variables)/\\d+"],
  ["DELETE", "/workspaces/\\d+/(?:tags|triggers|variables)/\\d+"],
  ["POST", "/workspaces/\\d+/(?:tags|triggers|variables)/\\d+:revert"],
  ["POST", "/workspaces/\\d+/templates"], // only for the test helper
  ["DELETE", "/workspaces/\\d+/templates/\\d+"],
  ["POST", "/workspaces/\\d+:create_version", "staging"],
  ["POST", "/environments"],
  ["PUT", "/environments/\\d+"],
].map(([method, path, access]) => ({ method, path: new RegExp(`^${CONTAINER}${path}$`), access }));
const READ = /^accounts(?:\/\w+)*(?:\/containers:lookup|\/versions:live|\/version_headers:latest)?$/;

function checkAllowed(ctx, method, path) {
  const allowed = method === "GET" ? READ.test(path) : ctx.write && WRITES.some((w) => w.method === method && w.path.test(path) && (!w.access || w.access === ctx.write));
  if (!allowed) throw new Error(`refused ${method} ${path}: only reads and confirmed writes to a draft or an environment are sent`);
}

// Whether a write whose answer never came was done is unknown: repeating it could do it twice.
function unknownOutcome(path, what) {
  const [, container, kind, id, saves] = /^(accounts\/\d+\/containers\/\d+)\/(\w+)(?:\/(\d+))?(:create_version)?/.exec(path);
  const check = saves ? `versions ${container}` : kind === "workspaces" && id ? `status ${container} --workspace ${id}` : `${kind} ${container}`;
  return new AxiError(`${what}; the change may or may not have been made, and was not sent again`, "OUTCOME_UNKNOWN", [
    `Check before repeating it: \`${BIN} ${check}\`${saves ? `; when the version was saved, workspace ${id} is gone from \`${BIN} workspaces ${container}\`` : ""}`,
  ]);
}

export async function request(ctx, path, query = {}, { method = "GET", body } = {}) {
  const write = method !== "GET";
  checkAllowed(ctx, method, path);
  const authHeaders = await (ctx.authHeaders ??= ctx.getAuthHeaders(ctx.env, ctx.write)); // one token serves the whole run
  const search = new URLSearchParams(Object.entries(query).flatMap(([k, v]) => (v === undefined ? [] : [v].flat().map((x) => [k, x])))).toString();
  const url = `${API}/${path}${search ? `?${search}` : ""}`;
  for (let attempt = 0; ; attempt++) {
    await pace(ctx);
    let res;
    let text;
    try {
      res = await ctx.fetchImpl(url, { method, headers: { ...authHeaders, Accept: "application/json", ...(body && { "Content-Type": "application/json" }) }, ...(body && { body: JSON.stringify(body) }) });
      text = await res.text();
    } catch (err) {
      if (write) throw unknownOutcome(path, `lost the connection to the Tag Manager API: ${err.message}`);
      if (attempt < 3) {
        await ctx.sleep(SERVER_WAITS[attempt] * 1000);
        continue;
      }
      throw new AxiError(`could not reach the Tag Manager API: ${err.message}`, "NETWORK_ERROR", ["Check the connection and retry"]);
    }
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      if (res.ok && write) throw unknownOutcome(path, "the Tag Manager API sent a reply that is not JSON");
      if (res.ok) throw new AxiError(`Tag Manager API sent a reply that is not JSON: ${text.slice(0, 300)}`, "BAD_RESPONSE");
    }
    ctx.redactor.learn(data);
    if (res.ok) return data;

    const { quota, daily, disabled } = refusal(res.status, data.error);
    if (write && res.status >= 500) throw unknownOutcome(path, `Tag Manager API ${res.status}: ${data.error?.message || "server error"}`);
    // Google checks no fingerprint on these: after a wait the item or draft may be another than the one just looked at
    const once = method === "DELETE" || /:(create_version|sync)$/.test(path);
    const waits = quota ? (daily || once ? [] : QUOTA_WAITS) : [500, 502, 503, 504].includes(res.status) ? SERVER_WAITS : [];
    if (attempt < waits.length) {
      const asked = Number(res.headers?.get?.("retry-after")) || 0;
      // a short Retry-After does not outlast the 100 seconds the quota is counted over
      const wait = Math.min(quota ? Math.max(asked, waits[attempt]) : asked || waits[attempt], MAX_WAIT);
      process.stderr.write(`retry ${attempt + 1}: HTTP ${res.status}${quota ? " (quota)" : ""}, waiting ${wait}s\n`);
      await ctx.sleep(wait * 1000);
      continue;
    }
    const msg = data.error?.message || text.slice(0, 300) || `HTTP ${res.status}`;
    if (quota) {
      throw new AxiError(`Tag Manager API quota used up (${res.status}): ${msg}`, "QUOTA_EXCEEDED", [
        daily ? "The day's requests are used up: the count starts again at midnight Pacific time" : "Google allows 25 requests per 100 seconds for the whole Cloud project: wait two minutes and retry",
        "This is not an access problem. Reading an export with --file needs no request",
      ]);
    }
    const help = [];
    if (res.status === 401) help.push(`Credentials were rejected: run \`${BIN} auth login\` again`);
    if (disabled) help.push("Enable the Tag Manager API in the credentials' Cloud project");
    else if (res.status === 403 && path.endsWith(":create_version")) {
      help.push("Saving a version takes Approve access to the container (Tag Manager: Admin, User Management), for a service account's email too", `and a sign-in with the versions scope: \`${BIN} auth login --staging\`; gcloud's own login needs https://www.googleapis.com/auth/tagmanager.edit.containerversions among its --scopes`);
    } else if (res.status === 403 && write) {
      help.push("Changing a draft or an environment takes at least Edit access to the container (Tag Manager: Admin, User Management), for a service account's email too", `and a sign-in with the edit scope: \`${BIN} auth login --write\`; gcloud's own login needs https://www.googleapis.com/auth/tagmanager.edit.containers among its --scopes`);
    } else if (res.status === 403) help.push(`This account has no access to it: run \`${BIN} accounts\` to see what it can read`, `If the sign-in lacks the Tag Manager scope, run \`${BIN} auth login\``);
    if (write && ([409, 412].includes(res.status) || /fingerprint/i.test(msg))) help.push("The item changed since the dry-run: run it with --dry-run again and use the new fingerprint");
    if (res.status === 404) help.push(`Run \`${BIN} accounts\` and \`${BIN} containers <account>\` to see what this account can read`);
    throw new AxiError(`Tag Manager API ${res.status}: ${msg}`, `HTTP_${res.status}`, help);
  }
}

export async function requestAll(ctx, path, key) {
  const items = [];
  let pageToken;
  do {
    const data = await request(ctx, path, { pageToken });
    items.push(...(data[key] ?? []));
    pageToken = data.nextPageToken;
  } while (pageToken);
  return items;
}
