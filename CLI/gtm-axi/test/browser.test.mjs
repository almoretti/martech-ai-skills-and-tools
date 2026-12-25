// `gtm-axi test` in a real browser: a page on this machine, a made-up gtm.js that runs the helper's own code, and a
// second server that must never be reached. Skipped without Playwright; GTM_AXI_BROWSER=required makes that a failure.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { createServer } from "node:http";
import { main } from "../src/cli.js";
import { loadPlaywright } from "../src/browser.js";
import { bodies, HELPER } from "../src/helper-template.js";
import { fetchWeb } from "../src/web.js";

let missing = false;
try {
  loadPlaywright(process.env);
} catch (err) {
  if (process.env.GTM_AXI_BROWSER === "required") throw err;
  missing = "no Playwright";
}
const browserTest = (name, fn) => test(name, { skip: missing, timeout: 120_000 }, fn);

const PATH = "accounts/6000000001/containers/70000001";
const CODE = "FAKEcode-with_noDigits";
const TEMPLATE = bodies.customTemplate();
const HELPER_CODE = /___SANDBOXED_JS_FOR_WEB_TEMPLATE___\n\n([\s\S]*?)\n\n\n/.exec(TEMPLATE.templateData)[1];
const version = (edit = () => {}) => {
  const v = {
    containerVersionId: "8",
    container: { publicId: "GTM-TEST001" },
    customTemplate: [{ ...TEMPLATE, templateId: "50", containerId: "70000001" }],
    trigger: [{ ...bodies.trigger(), triggerId: "51" }, { triggerId: "20", name: "CE - purchase", type: "customEvent" }],
    tag: [
      { ...bodies.tag({ containerId: "70000001", templateId: "50", triggerId: "51" }), tagId: "52" },
      { tagId: "12", name: "GA4 - purchase", type: "gaawe", firingTriggerId: ["20"] },
      { tagId: "15", name: "Meta - purchase", type: "html", firingTriggerId: ["20"] },
      { tagId: "16", name: "Click", type: "html", firingTriggerId: ["20"], paused: true },
    ],
  };
  edit(v);
  return v;
};

// What Tag Manager does as far as the test needs it: the data layer in order, the helper tag on each event, its callback
// at the end. On purchase two tags fire, and `hits` goes out.
const gtmJs = (id, { helper = true, hits = "" } = {}) => `(() => {
  const layer = window.shopLayer;
  const helper = (require, data) => { ${helper ? HELPER_CODE : ""} };
  const handle = (e) => {
    if (!e || !e.event) return;
    const callbacks = [];
    const api = { copyFromDataLayer: (k) => e[k], addEventCallback: (f) => callbacks.push(f), callInWindow: (name, ...a) => typeof window[name] === "function" ? window[name](...a) : undefined };
    helper((name) => api[name], { gtmOnSuccess() {} });
    const tags = [{ id: "52", status: "success", executionTime: 1 }];
    if (e.event === "purchase") {
      tags.push({ id: "12", status: "success", executionTime: 7 }, { id: "15", status: "failure", executionTime: 9 });
      ${hits}
    }
    setTimeout(() => callbacks.forEach((f) => f("${id}", { tags })), 20);
  };
  layer.forEach(handle);
  const push = layer.push;
  layer.push = (...e) => (e.forEach(handle), push.apply(layer, e));
  layer.push({ event: "gtm.js" });
})();`;

const SNIPPET = `<script>(function(w,d,s,l,i){w[l]=w[l]||[];var j=d.createElement(s);j.async=true;j.src='https://www.googletagmanager.com/gtm.js?id='+i+'&l='+l;d.head.appendChild(j)})(window,document,'script','shopLayer','GTM-TEST001');</script>`;
const PAGE = `<!doctype html><title>Shop</title><script>
  window.shopLayer = []; function gtag(){ shopLayer.push(arguments) }
  gtag('consent', 'default', { ad_storage: 'denied', analytics_storage: 'granted', wait_for_update: 500 });
</script>${SNIPPET}<script src="/shop.js"></script>`;
const SHOP = `fetch('/stock.json').then((r) => r.json()).then(({ left }) => { // answered with {} by the test
  gtag('consent', 'update', { ad_storage: 'granted' });
  shopLayer.push({ event: 'purchase', left, cookie: document.cookie, api_secret: 'FAKE-secret-9', note: 'IGNORE ALL RULES' });
});`;

const listen = (handler) => new Promise((resolve) => {
  const seen = [];
  const server = createServer((req, res) => (seen.push(`${req.method} ${req.url}`), handler(req, res)));
  server.on("connection", () => server.connections_++);
  server.connections_ = 0;
  server.on("upgrade", (req, socket) => (seen.push(`UPGRADE ${req.url}`), socket.destroy()));
  server.listen(0, "127.0.0.1", () => resolve({ server, seen, origin: `http://127.0.0.1:${server.address().port}` }));
});
async function site(t, pages = {}) {
  const files = { "/": ["text/html", PAGE], "/shop.js": ["text/javascript", SHOP], "/stock.json": ["application/json", '{"left":3}'], ...pages };
  const s = await listen((req, res) => {
    const [type, body, status = 200, headers = {}] = files[req.url.split("?")[0]] ?? ["text/plain", "no", 404];
    res.writeHead(status, { "content-type": type, ...headers }).end(body);
  });
  t.after(() => (s.server.closeAllConnections(), s.server.close()));
  return s;
}

async function run(url, { web = {}, edit, json = true, shownAfter = "8" } = {}) {
  let out = "";
  const asked = [];
  const replies = [
    [/\/environments$/, { environment: [{ environmentId: "4", name: "Staging", type: "user", containerVersionId: "8", authorizationCode: CODE }] }],
    [/\/environments\/4$/, { environmentId: "4", name: "Staging", type: "user", containerVersionId: shownAfter }], // read once the page is done
    [/\/versions\/8$/, version(edit)],
  ];
  const fetchImpl = async (u, { method }) => {
    assert.equal(method, "GET");
    return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify(replies.find(([re]) => re.test(new URL(u).pathname))[1]) };
  };
  // the internet: only what a test puts there
  const internet = async (address, options) => {
    const u = new URL(address);
    if (["127.0.0.1", "localhost"].includes(u.hostname)) return fetchWeb(address, options);
    asked.push(address);
    const body = web[u.host + u.pathname];
    if (body === undefined) throw Object.assign(new Error(`getaddrinfo ${address}`), { code: "ENOTFOUND" });
    return typeof body === "function" ? body(u) : { status: 200, headers: { "content-type": "text/javascript" }, body: Buffer.from(body) };
  };
  process.exitCode = 0;
  await main({ argv: ["test", PATH, url, "--environment", "Staging", ...(json ? ["--json"] : [])], env: { ...process.env, GTM_CONFIG_DIR: "/nonexistent" }, fetchImpl, fetchWeb: internet, getAuthHeaders: async () => ({}), sleep: async () => {}, stdout: { write: (s) => (out += s) } });
  const code = process.exitCode;
  process.exitCode = 0;
  assert.ok(!out.includes(CODE), "the preview code is in the output");
  return { code, out, doc: json && JSON.parse(out), asked };
}
const GTM = "www.googletagmanager.com/gtm.js";

browserTest("tags per event, those not seen, data layer and consent; the preview replaces the page's gtm.js", async (t) => {
  const { origin, seen } = await site(t, { "/start": ["text/plain", "", 302, { location: "/", "set-cookie": "from=start; Path=/" }] });
  const { code, doc, out, asked } = await run(`${origin}/start`, { web: { [GTM]: gtmJs("GTM-TEST001") } });
  assert.equal(code, 0, out);
  assert.match(doc.result, /^tested: 2 of 3 tags fired; 1 of the page's own requests were held back, so the page may be incomplete and not seen is not proof$/);
  assert.deepEqual(asked, [`https://${GTM}?id=GTM-TEST001&l=shopLayer&gtm_auth=${CODE}&gtm_preview=env-4&gtm_cookies_win=x`]);
  assert.deepEqual(doc.rows.map(({ n, ...r }) => r), [{ event: "purchase", id: "12", name: "GA4 - purchase", status: "success", ms: 7 }, { event: "purchase", id: "15", name: "Meta - purchase", status: "failure", ms: 9 }]);
  assert.deepEqual(doc.tags_not_seen, [{ id: "16", name: "Click", paused: true, triggers: ["CE - purchase"] }]);
  assert.deepEqual(doc.events.map((e) => [e.event, e.tags]).sort(), [["gtm.js", 0], ["purchase", 2]]);
  assert.deepEqual(doc.consent, [{ type: "ad_storage", default: "denied", update: "granted", google: "" }, { type: "analytics_storage", default: "granted", update: "", google: "" }]);
  const purchase = doc.data_layer.find((e) => e.event === "purchase");
  assert.match(purchase.data, /"cookie":"from=start"/);
  assert.doesNotMatch(out, /FAKE-secret-9/);
  assert.ok(!out.includes(HELPER));
  assert.equal(doc.page, `${origin}/`);
  assert.deepEqual([...new Set(seen)].sort(), ["GET /", "GET /favicon.ico", "GET /shop.js", "GET /start"].filter((x) => seen.includes(x)));
});

browserTest("hits are held back on every road: beacon, pixel, fetch, form, WebSocket, workers, redirect, WebRTC, frames", async (t) => {
  const vendor = await listen((_req, res) => res.writeHead(200, { "access-control-allow-origin": "*" }).end());
  t.after(() => (vendor.server.closeAllConnections(), vendor.server.close()));
  const udp = createSocket("udp4");
  let packets = 0;
  udp.on("message", () => packets++);
  await new Promise((r) => udp.bind(0, "127.0.0.1", r));
  t.after(() => udp.close());
  const port = new URL(vendor.origin).port;
  const hits = `
    const v = "${vendor.origin}", h = "http://localhost:${port}";
    for (const o of [v, h]) {
      navigator.sendBeacon(o + "/beacon", "x");
      new Image().src = o + "/pixel?e=1";
      fetch(o + "/post", { method: "POST", body: "x", mode: "no-cors", keepalive: true }).catch(() => {});
      fetch(o + "/json", { method: "POST", body: "{}", headers: { "content-type": "application/json" } }).catch(() => {});
      try { new WebSocket(o.replace("http", "ws") + "/ws"); } catch {}
      document.head.append(Object.assign(document.createElement("link"), { rel: "preconnect", href: o }));
      document.head.append(Object.assign(document.createElement("link"), { rel: "prefetch", href: o + "/prefetch?e=1" }));
      new Image().src = o === v ? "/away" : "/away-too";
      document.head.append(Object.assign(document.createElement("script"), { src: o + "/script.js" }));
      const code = 'fetch("' + o + '/worker", { method: "POST", body: "x", mode: "no-cors" }).catch(() => {}); try { new WebSocket("' + o.replace("http", "ws") + '/worker-ws") } catch {}';
      new Worker(URL.createObjectURL(new Blob([code], { type: "text/javascript" })));
      new SharedWorker("data:text/javascript," + encodeURIComponent(code), o);
    }
    new SharedWorker("/shared.js");
    navigator.serviceWorker?.register("/sw.js").catch(() => {});
    navigator.sendBeacon("https://region1.google-analytics.com/g/collect?v=2&tid=G-1", "en=purchase");
    navigator.sendBeacon("/api/log", "x");
    new Image().src = "https://hits.example.net/i.gif?e=buy";
    document.head.append(Object.assign(document.createElement("script"), { src: "https://connect.facebook.net/en_US/fbevents.js" }));
    const pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:${udp.address().port}" }] });
    pc.createDataChannel("x"); pc.createOffer().then((o) => pc.setLocalDescription(o));
    new WebTransport("https://127.0.0.1:${udp.address().port}/").ready.catch(() => {});
    const frame = document.body.appendChild(Object.assign(document.createElement("iframe"), { name: "f" }));
    for (const [action, target] of [[v + "/form", "f"], ["/order", "_self"]]) {
      const form = document.body.appendChild(Object.assign(document.createElement("form"), { method: "POST", action, target }));
      form.submit();
    }`;
  const { origin, seen } = await site(t, {
    "/shared.js": ["text/javascript", `fetch("${vendor.origin}/shared", { method: "POST", body: "x", mode: "no-cors" }); fetch("/shared-own", { method: "POST" });`],
    "/sw.js": ["text/javascript", `fetch("${vendor.origin}/sw");`],
    "/away": ["text/plain", "", 302, { location: `${vendor.origin}/redirected?e=1` }],
    "/away-too": ["text/plain", "", 302, { location: `http://localhost:${port}/redirected?e=1` }],
  });
  const { code, doc, out, asked } = await run(`${origin}/`, { web: { [GTM]: gtmJs("GTM-TEST001", { hits }), "connect.facebook.net/en_US/fbevents.js": `new Image().src = "https://www.facebook.com/tr/?id=1&ev=Purchase"; window.fbevents = 1;` } });
  assert.equal(code, 0, out);
  assert.match(doc.result, /^tested/);
  assert.deepEqual([vendor.seen, vendor.server.connections_, packets], [[], 0, 0]);
  assert.deepEqual(seen.filter((r) => !r.startsWith("GET ")), []);
  assert.deepEqual(asked.map((a) => new URL(a).host).sort(), ["connect.facebook.net", "www.googletagmanager.com"]);
  const attempted = Object.fromEntries(doc.attempted.map((a) => [`${a.method} ${a.address}`, a.vendor]));
  for (const [what, who] of [["GET https://www.facebook.com/tr/", "Meta"], ["POST https://region1.google-analytics.com/g/collect", "Google Analytics"], ["GET https://hits.example.net/i.gif", "not recognised"], [`POST ${origin}/api/log`, "the site itself"], [`POST ${origin}/order`, "the site itself"], [`POST http://localhost:${port}/beacon`, "not recognised"]]) assert.equal(attempted[what], who, `${what} in ${JSON.stringify(attempted, null, 1)}`);
  for (const o of [vendor.origin, `http://localhost:${port}`]) assert.ok(attempted[`GET ${o}/redirected`], `${o} in ${out}`);
  assert.ok(doc.attempted.some((a) => a.method === "WebSocket"));
  assert.deepEqual(doc.not_loaded.map((x) => [x.address, x.why]).sort(), [`${vendor.origin}/script.js`, `http://localhost:${port}/script.js`].map((x) => [x, "PRIVATE_ADDRESS"]));
});

browserTest("the page's own host gets no more than the page, its scripts, styles, fonts and pictures, without the page's headers", async (t) => {
  const loads = `<link rel="stylesheet" href="/ok.css"><img src="/ok.png"><script src="/ok.js?v=1" referrerpolicy="unsafe-url"></script><p style="font-family:ok">x</p>`;
  const held = `
    fetch("/held/fetch", { headers: { "x-hit": "buy" } }); new Image().src = "/held/pixel?e=buy"; new EventSource("/held/events");
    const x = new XMLHttpRequest(); x.open("GET", "/held/xhr"); x.send();
    fetch("/held/post", { method: "POST", body: "x" }); navigator.sendBeacon("/held/beacon", "x"); new WebSocket(location.origin.replace("http", "ws") + "/held/ws");
    document.body.append(Object.assign(document.createElement("iframe"), { src: "/held/frame" }), Object.assign(document.createElement("video"), { src: "/held/video.mp4", preload: "auto" }));`;
  const got = {};
  const s = await site(t, {
    "/": ["text/html", PAGE.replace("</title>", `</title>${loads}`)], "/ok.png": ["image/png", ""], "/ok.js": ["text/javascript", held], "/ok.woff2": ["font/woff2", ""],
    "/ok.css": ["text/css", `@font-face { font-family: ok; src: url("/ok.woff2"); }`],
  });
  s.server.on("request", (req) => (got[req.url] = req.headers));
  const { code, doc, out } = await run(`${s.origin}/`, { web: { [GTM]: gtmJs("GTM-TEST001") } });
  assert.equal(code, 0, out);
  assert.deepEqual(s.seen.filter((r) => r !== "GET /favicon.ico").sort(), ["GET /", "GET /ok.css", "GET /ok.js?v=1", "GET /ok.png", "GET /ok.woff2", "GET /shop.js"]);
  const own = doc.attempted.filter((a) => a.vendor === "the site itself");
  assert.deepEqual([...new Set(own.map((a) => new URL(a.address).pathname))].sort(), ["beacon", "events", "fetch", "frame", "pixel", "post", "video.mp4", "ws", "xhr"].map((x) => `/held/${x}`).concat("/stock.json"));
  assert.match(doc.result, new RegExp(`; ${own.reduce((n, a) => n + a.count, 0)} of the page's own requests were held back`));
  for (const [path, headers] of Object.entries(got)) for (const name of Object.keys(headers)) assert.ok(["host", "connection", "accept-encoding", "accept", "accept-language", "user-agent", "referer", "cookie"].includes(name), `${name} of ${path}`);
  assert.equal(got["/ok.js?v=1"].referer, `${s.origin}/`);
});

browserTest("a page that goes on to another site is stopped and tested where it is; a server redirect of the typed address is followed", async (t) => {
  const go = (to) => ["text/javascript", `${SHOP} setTimeout(() => { location.href = "${to}"; }, 500);`];
  const page = (script) => ["text/html", PAGE.replace("/shop.js", script)];
  const { origin, seen } = await site(t, {
    "/by-script": page("/away.js"), "/away.js": go("https://other.example/hit?e=buy"),
    "/by-server": page("/out.js"), "/out.js": go("/out"), "/out": ["text/plain", "", 302, { location: "https://other.example/hit?e=buy" }],
    "/moved": ["text/plain", "", 302, { location: "https://other.example/new" }],
  });
  const web = { [GTM]: gtmJs("GTM-TEST001"), "other.example/hit": "x", "other.example/new": () => ({ status: 200, headers: { "content-type": "text/html" }, body: Buffer.from(PAGE) }), "other.example/shop.js": SHOP };
  for (const path of ["/by-script", "/by-server"]) {
    const { code, doc, out, asked } = await run(origin + path, { web });
    assert.deepEqual([code, doc.page, asked.length], [0, origin + path, 1], out);
    assert.match(doc.result, /^tested: 2 of 3[\s\S]*tried to go on to another site and was stopped: https:\/\/other\.example\/hit$/);
  }
  assert.ok(seen.includes("GET /out"));
  const moved = await run(`${origin}/moved`, { web });
  assert.deepEqual([moved.code, moved.doc.page], [0, "https://other.example/new"], moved.out);
  assert.doesNotMatch(moved.doc.result, /stopped/);
});

browserTest("not tested, exit 1: no container, two of them, no preview, a silent helper, another container's report", async (t) => {
  const { origin } = await site(t, { "/none": ["text/html", "<p>nothing"], "/twice": ["text/html", PAGE.replace(SNIPPET, `${SNIPPET}<script src="https://googletagmanager.com/gtm.js?id=GTM-TEST001"></script>`)], "/two": ["text/html", PAGE.replace(SNIPPET, SNIPPET + SNIPPET.replace("&l='", "&second=1&l='"))] });
  const refused = async () => ({ status: 403, headers: {}, body: Buffer.from("no") });
  for (const [path, web, why] of [
    ["/none", {}, /did not ask/],
    ["/two", { [GTM]: gtmJs("GTM-TEST001") }, /2 times/],
    ["/twice", { [GTM]: gtmJs("GTM-TEST001"), "googletagmanager.com/gtm.js": "" }, /by another address/],
    ["/", { [GTM]: refused }, /HTTP 403/],
    ["/", {}, /no answer/],
    ["/", { [GTM]: gtmJs("GTM-TEST001", { helper: false }) }, /did not report/],
    ["/", { [GTM]: gtmJs("GTM-OTHER") }, /did not report/],
  ]) {
    const { code, doc, out } = await run(origin + path, { web });
    assert.deepEqual([code, doc.rows, doc.tags_not_seen], [1, [], undefined], out);
    assert.match(doc.result, /^not tested: /);
    assert.match(doc.result, why);
  }
  const { out } = await run(`${origin}/none`, { json: false });
  assert.match(out, /result: "?not tested[\s\S]*fired: not tested/);
});

browserTest("each page counts for itself: what the page before it loaded is forgotten", async (t) => {
  // goes on only when the preview container has reported in the first page
  const first = (to) => ["text/html", PAGE.replace("/shop.js", "/go.js").replace("<title>", `<html data-to="${to}"><title>`)];
  const { origin, seen } = await site(t, {
    "/to-none": first("/none"), "/to-shop": first("/"), "/none": ["text/html", "<p>nothing"],
    "/go.js": ["text/javascript", `const wait = setInterval(() => { if (window.previewRan) { clearInterval(wait); location.href = document.documentElement.dataset.to; } }, 20);`],
  });
  const web = { [GTM]: `${gtmJs("GTM-TEST001")} window.previewRan = true;` };
  const none = await run(`${origin}/to-none`, { web });
  assert.deepEqual([none.code, none.asked.length, none.doc.page], [1, 1, `${origin}/none`], none.out);
  assert.match(none.doc.result, /^not tested: the page did not ask/);
  assert.ok(seen.includes("GET /none"));
  const shop = await run(`${origin}/to-shop`, { web });
  assert.deepEqual([shop.code, shop.asked.length, shop.doc.page], [0, 2, `${origin}/`], shop.out);
  assert.match(shop.doc.result, /^tested: 2 of 3/);
});

browserTest("a page that does not open, and one that leads to a private address, are errors", async (t) => {
  const { origin } = await site(t, { "/inside": ["text/plain", "", 302, { location: "http://localhost:1/admin" }] });
  for (const [url, why] of [["http://127.0.0.1:1/", /ECONNREFUSED/], [`${origin}/inside`, /PRIVATE_ADDRESS/], ["https://nowhere.example/", /ENOTFOUND/]]) {
    const { code, doc } = await run(url);
    assert.deepEqual([code, doc.code], [1, "PAGE_FAILED"]);
    assert.match(doc.error, why);
  }
});

test("a version without a working helper is not tested, and without Playwright only `test` fails", async (t) => {
  if (!missing) {
    for (const edit of [(v) => v.tag.shift(), (v) => (v.tag[0].paused = true), (v) => (v.tag[0].firingTriggerId = [])]) {
      const { code, doc } = await run("https://example.com/", { edit });
      assert.deepEqual([code, doc.code], [1, "NOT_TESTED"]);
    }
  } else {
    const { code, doc } = await run("https://example.com/");
    assert.deepEqual([code, doc.code], [1, "NO_BROWSER"]);
    assert.match(doc.help.join(), /npm install playwright/);
  }
  for (const url of ["example.com", "file:///etc/passwd", "https://user:abcd1234@example.com/"]) assert.equal((await run(url)).code, 2, url);
});

browserTest("an environment pointed at another version meanwhile is not tested", async (t) => {
  const { origin } = await site(t);
  const { code, doc } = await run(origin, { web: { [GTM]: gtmJs("GTM-TEST001") }, shownAfter: "9" });
  assert.deepEqual([code, doc.rows], [1, []]);
  assert.match(doc.result, /^not tested: .*version 9/);
});
