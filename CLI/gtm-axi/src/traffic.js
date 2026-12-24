// What `gtm-axi test` does with each request of the page: load it, swap it for the preview container, or answer it with
// a stub. Only what is listed here loads, all else is stubbed, on the page's own host too, and no option changes that.

// [vendor, its hosts, its scripts that may load because the hits come from them]. Hits can be scripts as well, so every
// other request to these hosts is stubbed.
const VENDORS = [
  ["Google Analytics", /(^|\.)(google-analytics\.com|analytics\.google\.com)$/, /^\/(analytics|ga|plugins\/ua\/\w+)\.js$/],
  ["Google Tag Manager", /(^|\.)googletagmanager\.com$/, /^\/(gtm\.js|gtag\/js|gtag\/destination)$/],
  ["Google Ads", /(^|\.)(googleadservices\.com|doubleclick\.net|googlesyndication\.com|googletagservices\.com)$/, /^\/(pagead\/(js\/)?|tag\/js\/)[\w-]+\.js$/],
  ["Meta", /(^|\.)facebook\.(com|net)$/, /^\/(\w+\/\w+\.js|signals\/(config\/\d+|plugins\/[\w.-]+\.js))$/],
  ["Microsoft Advertising", /^bat\.bing\.(com|net)$/, /^\/(bat|p\/(action|insights)\/[\w/]+)\.js$/],
  ["Microsoft Clarity", /(^|\.)clarity\.ms$/, /^\/(tag\/[\w/]+|s\/[\w.-]+\/clarity\.js)$/],
  ["TikTok", /(^|\.)(analytics\.tiktok\.com|analytics-sg\.tiktok\.com|tiktokw\.us)$/, /^\/i18n\/pixel\/[\w./-]+\.js$/],
  ["LinkedIn", /(^|\.)(ads\.linkedin\.com|licdn\.com)$|^(www\.|dc\.)?linkedin\.com$/, /^\/li\.lms-analytics\/[\w.-]+\.js$/],
  ["Pinterest", /^(ct|log|trk)\.pinterest\.com$/, /^\/static\/[\w./-]+\.js$/],
  ["Snapchat", /^tr\d*(-\w+)?\.snapchat\.com$/, /^\/config\/[\w./-]+\.js$/],
  ["Reddit", /^(alb|pixel-config|events)\.reddit(static)?\.com$/, /^$/],
  ["X", /^(analytics\.(twitter|x)\.com|t\.co|static\.ads-twitter\.com|ads-(api|twitter)\.(x|twitter)\.com)$/, /^\/[\w-]+\.js$/],
  ["Criteo", /(^|\.)criteo\.(com|net)$/, /^\/js\/ld\/[\w.-]+\.js$/],
  ["Taboola", /^(trc|trc-events|cdn)\.taboola\.com$/, /^\/libtrc\/[\w./-]+\.js$/],
  ["Outbrain", /^(tr|amplify|wave)\.outbrain\.com$/, /^\/cp\/obtp\.js$/],
  ["Amazon Ads", /(^|\.)amazon-adsystem\.com$/, /^\/aat\/amzn\.js$/],
  ["The Trade Desk", /(^|\.)adsrvr\.org$/, /^\/[\w-]+\.js$/],
  ["Hotjar", /(^|\.)hotjar\.(com|io)$/, /^\/(c\/hotjar-\d+|[\w.-]+)\.js$/],
  ["HubSpot", /^(track|forms)\.hubspot\.com$|(^|\.)(hs-analytics|hs-scripts|hsadspixel|hs-banner)\.(net|com)$/, /^\/[\w./-]+\.js$/],
  ["Klaviyo", /^(a|fast|static-tracking)\.klaviyo\.com$/, /^\/[\w./-]+\.js$/],
  ["PostHog", /(^|\.)posthog\.com$/, /^\/(static|array)\/[\w./-]+\.js$/],
  ["Amplitude", /(^|\.)amplitude\.com$/, /^\/(libs|script)\/[\w./-]+\.js$/],
  ["Mixpanel", /(^|\.)(mixpanel\.com|mxpnl\.com)$/, /^\/libs\/[\w./-]+\.js$/],
  ["Segment", /(^|\.)segment\.(io|com)$/, /^\/(analytics\.js|analytics-next|next-integrations)\/[\w./-]+\.js$/],
];
// Hits by the form of the address, whatever the host: server-side Tag Manager and other proxies run on the site's own name.
const HITS = [
  ["Google Analytics", ({ pathname: p, searchParams: q }) => /\/g\/collect\/?$/.test(p) || (/\/collect\/?$/.test(p) && ["tid", "v", "en", "cid"].some((k) => q.has(k)))],
  ["Matomo", ({ pathname: p }) => /\/(matomo|piwik)\.php$/.test(p)],
  ["Adobe Analytics", ({ pathname: p }) => /\/b\/ss\//.test(p)],
  ["Google Ads", ({ hostname: h, pathname: p }) => /(^|\.)google(\.\w{2,3}){1,2}$/.test(h) && /^\/(pagead|ccm|ads|rmkt|gmp|measurement)\//.test(p)],
  ["Google Ads", ({ pathname: p }) => /\/(pagead\/(1p-)?(conversion|viewthroughconversion|user-list|landing)|ccm\/(collect|form-data))\b/.test(p) && !/\.js$/.test(p)],
  ["Meta", ({ pathname: p, searchParams: q }) => /\/tr\/?$/.test(p) && q.has("id") && q.has("ev")],
];

export const OWN = "the site itself"; // in place of a vendor
const bare = (host) => host.replace(/^www\./, "");
// Whether a host is the page's own, with or without www, or one below it. One above it or beside it counts as another site: without
// the public suffix list, github.io looks like the parent of alice.github.io.
export function ownSite(host, pageHost) {
  const [a, b] = [bare(host), bare(pageHost)];
  return a === b || a.endsWith(`.${b}`);
}

const CONTAINER_VENDOR = "Google Tag Manager";
const CONTAINER_ADDRESS = "www.googletagmanager.com/gtm.js";
const LOADED_FROM_ANYWHERE = new Set(["script", "stylesheet", "font"]);

// `pageHost`: host and port. `mainPage`: the request that shows the page itself; `sentThere`: the server of the typed address
// redirected to it. `leaves`: a stubbed one, to another site. `unswapped`: the same container by another road, thus not the preview.
export function decide({ url, method, type, mainPage = false, sentThere = false }, { pageHost, container }) {
  const u = new URL(url);
  const known = VENDORS.find(([, hosts]) => hosts.test(u.hostname));
  const vendor = known?.[0] ?? HITS.find(([, is]) => is(u))?.[0];
  const own = ownSite(u.hostname, pageHost.replace(/:\d+$/, ""));
  const stub = (reason) => ({ action: "stub", vendor: vendor ?? (own ? OWN : "not recognised"), reason, leaves: mainPage && !own });
  if (!["http:", "https:"].includes(u.protocol)) return stub("not a web address");
  if (method !== "GET") return stub(vendor ? "tracking" : own ? "sends data to the site" : "sends data to another site");
  if (type === "script" && known?.[0] === CONTAINER_VENDOR && u.searchParams.get("id")?.toUpperCase() === container) {
    return u.host + u.pathname === CONTAINER_ADDRESS ? { action: "swap" } : { ...stub("the container outside gtm.js"), unswapped: true };
  }
  if (vendor) return known && type === "script" && known[2].test(u.pathname) ? { action: "load" } : stub("tracking");
  if (mainPage) return own || sentThere ? { action: "load" } : stub("the page goes on to another site");
  if (LOADED_FROM_ANYWHERE.has(type)) return { action: "load" };
  // with a query it may be a pixel, and a subdomain may be a vendor's under the site's name
  if (type === "image" && u.host === pageHost && !u.search) return { action: "load" };
  return stub(type === "image" ? (u.search ? "an image with values in the address" : "an image of another host") : "not a script, style, font or picture of the page");
}

// All of a request's headers that go out. The referrer is made here: a page can write anything into its own.
export function headersFor(asked, address, page) {
  const kept = Object.fromEntries(["accept", "accept-language", "user-agent"].filter((k) => asked[k]).map((k) => [k, asked[k]]));
  if (!asked.referer || !page) return kept;
  const from = new URL(page);
  return { ...kept, referer: from.origin === address.origin ? from.origin + from.pathname + from.search : `${from.origin}/` };
}

// The address of the preview, always https as it holds the code: that of the page, for a renamed data layer, with the environment's code as in the snippet Google gives for it.
export function previewAddress(url, { environmentId, code }) {
  const u = new URL(url);
  u.protocol = "https:";
  for (const [k, v] of Object.entries({ gtm_auth: code, gtm_preview: `env-${environmentId}`, gtm_cookies_win: "x" })) u.searchParams.set(k, v);
  return u.href;
}

const GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
const STUBS = { image: ["image/gif", GIF], script: ["text/javascript", ""], stylesheet: ["text/css", ""], document: ["text/html", "<!doctype html>"], fetch: ["application/json", "{}"], xhr: ["application/json", "{}"] };
export function stubAnswer(type, origin) {
  const [contentType, body] = STUBS[type] ?? ["text/plain", ""];
  return { status: 200, headers: { "content-type": contentType, "cache-control": "no-store", "access-control-allow-origin": origin ?? "*", ...(origin && { "access-control-allow-credentials": "true" }) }, body };
}
