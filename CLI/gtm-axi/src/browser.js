// A hidden browser that shows one page with the preview container and holds back its hits. The browser itself has no way out (see
// OFFLINE): what the page asks for is judged by traffic.js and, when it may load, fetched from here.
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AxiError } from "axi-sdk-js";
import { BIN } from "./args.js";
import { REPORT } from "./helper-template.js";
import { decide, headersFor, previewAddress, stubAnswer } from "./traffic.js";
import { privateAddress } from "./web.js";

const INSTALL = ["Install it once, outside this repository: `npm install playwright && npx playwright install --with-deps chromium`", `Then run \`${BIN} test\` in that folder, or set PLAYWRIGHT_DIR to it`, `Everything else in ${BIN} works without it`];

export function loadPlaywright(env) {
  for (const dir of [env.PLAYWRIGHT_DIR, process.cwd(), dirname(fileURLToPath(import.meta.url))].filter(Boolean)) {
    try {
      return createRequire(join(dir, "package.json"))("playwright");
    } catch (err) {
      if (err.code !== "MODULE_NOT_FOUND") throw new AxiError(`Playwright in ${dir} does not load: ${err.message.split("\n")[0]}`, "NO_BROWSER", INSTALL);
    }
  }
  throw new AxiError(`\`${BIN} test\` needs Playwright, which is optional and not installed`, "NO_BROWSER", INSTALL);
}

// Playwright does not show us everything: requests of shared workers and redirects go straight on. So no name resolves, all
// goes to a proxy that does not exist, and WebRTC may not go around it.
const OFFLINE = ["--host-resolver-rules=MAP * ~NOTFOUND", "--proxy-server=http://127.0.0.1:9", "--proxy-bypass-list=<-loopback>", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"];

// All the browser gets of our environment: where its libraries, fonts and temporary files are. Never a credential.
const BROWSER_ENV = ["LD_LIBRARY_PATH", "FONTCONFIG_FILE", "FONTCONFIG_PATH", "TMPDIR", "TEMP", "TMP", "SYSTEMROOT"];

async function launch(chromium, env) {
  const chromiumSandbox = env.GTM_AXI_NO_SANDBOX !== "1";
  try {
    return await chromium.launch({ headless: true, args: OFFLINE, chromiumSandbox, env: Object.fromEntries(BROWSER_ENV.filter((k) => env[k]).map((k) => [k, env[k]])) });
  } catch (err) {
    const why = String(err.message);
    if (chromiumSandbox && /sandbox|namespace/i.test(why)) {
      throw new AxiError("the browser's sandbox cannot start on this machine, so the page was not opened", "NO_SANDBOX", [
        "Run it as a normal user, not as root; on Ubuntu 23.10 and later, AppArmor has to allow the browser unprivileged user namespaces",
        "In a container or CI job that is thrown away: set GTM_AXI_NO_SANDBOX=1. The page's code then runs without that protection, so not on a machine that holds anything else",
      ]);
    }
    throw new AxiError(`the browser does not start: ${why.split("\n")[0]}`, "NO_BROWSER", ["Run `npx playwright install --with-deps chromium` where Playwright is installed"]);
  }
}

const OPEN_TIMEOUT = 45_000;
const QUIET = 3000; // ms without a request, counted from the page's load event
const MAX_TIME = 40_000;
const MAX_REDIRECTS = 10;

// Runs in the page. The helper tag calls it at the start of an event, and gets its number, and again with the tags at the end.
function reporter(name) {
  if (window !== window.top) return;
  const events = [];
  const report = (event, number, container, tags) => {
    if (number === undefined) return events.length < 1000 ? events.push({ event: String(event).slice(0, 200) }) : undefined;
    const e = events[number - 1];
    if (e && Array.isArray(tags)) Object.assign(e, { container: String(container), tags: tags.slice(0, 500).map((t) => ({ id: String(t.id), status: String(t.status).slice(0, 50), ms: Number(t.executionTime) })) });
    return true;
  };
  Object.defineProperty(report, "events", { value: events });
  Object.defineProperty(window, name, { value: report });
}

// Runs in the page at the end: the reports, the data layer and Google's consent state as plain, short data.
function snapshot({ report, layer }) {
  const plain = (v, depth = 0) => {
    if (typeof v === "string") return v.slice(0, 500);
    if (v === null || ["number", "boolean"].includes(typeof v)) return v;
    if (typeof v !== "object") return undefined;
    if (depth > 5 || v instanceof Node || v === window) return "[object]";
    if (Array.isArray(v)) return v.slice(0, 30).map((x) => plain(x, depth + 1) ?? null);
    const out = {};
    for (const k of Object.keys(v).slice(0, 50)) {
      try {
        out[k.slice(0, 100)] = plain(v[k], depth + 1);
      } catch {}
    }
    return out;
  };
  const pushed = Array.isArray(window[layer]) ? window[layer] : [];
  const command = (e) => Object.prototype.toString.call(e) === "[object Arguments]";
  const consent = {};
  try {
    for (const [type, e] of Object.entries(window.google_tag_data?.ics?.entries ?? {})) consent[type.slice(0, 100)] = [e.default, e.update].map((x) => (typeof x === "boolean" ? x : null));
  } catch {}
  return {
    events: window[report].events,
    pushes: pushed.length,
    layer: pushed.slice(0, 200).map((e) => (command(e) ? { command: plain([...e]) } : { push: plain(e) })),
    consent,
  };
}

const withoutHash = (url) => url.split("#")[0];
const errorCode = (err) => err?.code ?? err?.name ?? "unknown error"; // the message could hold an address

export async function browse(chromium, { url, container, environmentId, code, fetchWeb, env }) {
  const typed = new URL(url);
  const state = { pageHost: typed.host, swaps: [], unswapped: 0, stubbed: [], failed: [], stopped: [], layer: "dataLayer", pending: 0, last: Date.now() };
  const open = await privateAddress(url);
  const sentTo = new Set([withoutHash(typed.href)]); // the typed address and where servers redirected it to
  const browser = await launch(chromium, env);
  try {
    const context = await browser.newContext({ serviceWorkers: "block", acceptDownloads: false });
    await context.addInitScript(reporter, REPORT);
    const page = await context.newPage();
    const stubbed = (address, method, { vendor, reason }) => state.stubbed.push({ vendor, reason, method, address: address.origin + address.pathname });

    // For the page itself nothing is given: it stays where it is.
    const refuse = (address, req, d) => {
      stubbed(address, req.method, d);
      if (d.leaves) state.stopped.push(address.origin + address.pathname);
      return req.mainPage ? undefined : stubAnswer(req.type, req.headers.origin);
    };

    // Follows redirects here, each judged like a request of its own. For the page itself the browser is told to go there.
    const load = async (req) => {
      let address = new URL(req.url);
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const judge = (to) => decide({ ...req, url: to.href, sentThere: sentTo.has(withoutHash(to.href)) }, { pageHost: state.pageHost, container });
        const d = judge(address);
        if (d.unswapped) state.unswapped++;
        if (d.action === "stub") return refuse(address, req, d);
        const swap = d.action === "swap" && { ok: false };
        if (swap) {
          state.swaps.push(swap);
          state.layer = address.searchParams.get("l") || "dataLayer";
        }
        const cookies = [typed.host, state.pageHost].includes(address.host) ? await context.cookies(address.href) : [];
        const headers = { ...headersFor(req.headers, address, state.page), ...(cookies.length && { cookie: cookies.map((c) => `${c.name}=${c.value}`).join("; ") }) };
        const res = await fetchWeb(swap ? previewAddress(address.href, { environmentId, code }) : address.href, { headers, open });
        if (swap) Object.assign(swap, { status: res.status, ok: res.status === 200 });
        const next = !swap && res.status >= 300 && res.status < 400 && res.headers.location;
        // no Origin was sent, and many servers name the allowed one only when asked with it
        const cors = req.headers.origin && { "access-control-allow-origin": req.headers.origin, "access-control-allow-credentials": "true" };
        if (!next) return { ...res, headers: { ...Object.fromEntries(Object.entries(res.headers).filter(([k]) => !["content-encoding", "content-length", "transfer-encoding", "connection"].includes(k)).map(([k, v]) => [k, Array.isArray(v) ? v.join("\n") : v])), ...cors }, final: address };
        const target = new URL(next, address);
        if (req.type === "document") {
          if (!["http:", "https:"].includes(target.protocol)) throw Object.assign(new Error("redirect"), { code: "NOT_A_WEB_ADDRESS" });
          if (sentTo.has(withoutHash(address.href))) sentTo.add(withoutHash(target.href));
          const onward = judge(target); // before the page that is there gives way
          if (onward.action === "stub") return refuse(target, req, onward);
          const cookie = res.headers["set-cookie"];
          return { redirect: true, status: 200, headers: { "content-type": "text/html", "cache-control": "no-store", ...(cookie && { "set-cookie": cookie.join("\n") }) }, body: `<!doctype html><meta name="referrer" content="no-referrer"><script>location.replace(${JSON.stringify(target.href).replaceAll("<", "\\u003c")}${target.hash ? "" : "+location.hash"})</script>` };
        }
        address = target;
      }
      throw Object.assign(new Error("redirects"), { code: "TOO_MANY_REDIRECTS" });
    };

    await context.route(() => true, async (route) => {
      const request = route.request();
      let mainPage = false;
      try {
        mainPage = request.isNavigationRequest() && request.frame() === page.mainFrame();
      } catch {} // a frame that is not there yet: no main page
      const req = { url: request.url(), method: request.method(), type: request.resourceType(), headers: request.headers(), mainPage };
      state.pending++;
      state.last = Date.now();
      try {
        const answer = await load(req);
        if (!answer) {
          state.refused = "it is an address of a tracking vendor, sends data, or is another site the page itself went on to";
          return await route.abort("aborted");
        }
        if (mainPage) {
          Object.assign(state, { loaded: undefined, swaps: [], unswapped: 0 }); // what the page before it loaded says nothing about this one
          state.redirecting = !!answer.redirect;
          if (!answer.redirect) Object.assign(state, { page: answer.final.href, pageHost: answer.final.host, pageStatus: answer.status });
        }
        await route.fulfill({ status: answer.status, headers: answer.headers, body: answer.body });
      } catch (err) {
        if (mainPage) state.refused = errorCode(err);
        else state.failed.push({ address: new URL(req.url).origin + new URL(req.url).pathname, why: errorCode(err) });
        await route.abort("aborted").catch(() => {}); // "aborted" keeps the page that is there
      } finally {
        state.pending--;
        state.last = Date.now();
      }
    });
    context.on("page", (p) => p.on("websocket", (ws) => watchSocket(ws)));
    const watchSocket = (ws) => stubbed(new URL(ws.url()), "WebSocket", decide({ url: ws.url().replace(/^ws/, "http"), method: "WebSocket", type: "websocket" }, { pageHost: state.pageHost, container }));
    page.on("websocket", watchSocket);
    page.on("load", () => (state.loaded = Date.now()));

    const noPage = () => new AxiError(`could not open ${typed.origin}${typed.pathname}: ${state.refused ?? "no answer in time"}`, "PAGE_FAILED", ["Check the address in a browser of your own; a redirect to a private address is not followed"]);
    const start = Date.now();
    await page.goto(url, { waitUntil: "commit", timeout: OPEN_TIMEOUT }).catch((err) => {
      if (!state.page && !state.redirecting) throw state.refused ? noPage() : new AxiError(`could not open ${typed.origin}${typed.pathname}: ${errorCode(err)}`, "PAGE_FAILED");
    });
    const quiet = () => state.page && !state.redirecting && state.loaded && !state.pending && Date.now() - Math.max(state.last, state.loaded) > QUIET;
    while (!quiet() && Date.now() - start < MAX_TIME && !(state.refused && !state.page)) await new Promise((r) => setTimeout(r, 200));
    if (!state.page) throw noPage();
    state.busy = !quiet();
    let timer;
    const late = new Promise((r) => (timer = setTimeout(r, 10_000)));
    state.seen = await Promise.race([page.evaluate(snapshot, { report: REPORT, layer: state.layer }).catch(() => undefined), late]);
    clearTimeout(timer);
    return state;
  } finally {
    await browser.close().catch(() => {});
  }
}
