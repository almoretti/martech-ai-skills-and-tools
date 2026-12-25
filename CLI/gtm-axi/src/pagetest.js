// `test`: what fired on a page with the version an environment shows. Experimental.
import { AxiError } from "axi-sdk-js";
import { BIN, noMore, parseArgs, takeContainer, usage } from "./args.js";
import { browse, loadPlaywright } from "./browser.js";
import { findHelper } from "./helper-template.js";
import { request } from "./http.js";
import { readVersion } from "./source.js";
import { checkUrl, openEnvironment } from "./staging.js";
import { OWN } from "./traffic.js";

const MAX_ROWS = 100;
const some = (rows, empty) => (rows.length ? rows.slice(0, MAX_ROWS) : empty);

// The same rows once, with how often.
function counted(rows) {
  const found = new Map();
  for (const row of rows) {
    const key = JSON.stringify(row);
    found.set(key, { ...row, count: (found.get(key)?.count ?? 0) + 1 });
  }
  return [...found.values()];
}

function whyNot({ swaps, unswapped, seen }, reports, container) {
  if (!swaps.length) return `the page did not ask www.googletagmanager.com for ${container}: its snippet may be missing, wait for consent or a click, or load through another address`;
  if (swaps.length > 1) return `the page loaded ${container} ${swaps.length} times, so what fired cannot be told apart`;
  if (!swaps[0].ok) return `Google did not give the preview container (${swaps[0].status ? `HTTP ${swaps[0].status}` : "no answer"})`;
  if (unswapped) return `the page also asked for ${container} by another address than www.googletagmanager.com/gtm.js`;
  if (!seen) return "the page did not answer at the end";
  if (!reports.length) return "the preview container loaded, but the test helper did not report";
  return undefined;
}

// `default` and `update` as the data layer had them; `google` is what Google's tags hold, which also covers consent set without it.
function consentRows({ layer = [], consent = {} } = {}) {
  const types = new Map(Object.entries(consent).map(([type, [first, update]]) => [type, { type, default: "", update: "", google: { true: "granted", false: "denied" }[update ?? first] ?? "" }]));
  for (const { command } of layer) {
    if (command?.[0] !== "consent" || !["default", "update"].includes(command[1])) continue;
    for (const [type, state] of Object.entries(command[2] ?? {})) {
      if (["region", "wait_for_update"].includes(type)) continue;
      if (!types.has(type)) types.set(type, { type, default: "", update: "", google: "" });
      types.get(type)[command[1]] = String(state);
    }
  }
  return [...types.values()];
}

export async function test(ctx, args) {
  const where = "test";
  const { flags, positional } = parseArgs(args, { environment: "string", json: "boolean" }, where);
  const container = takeContainer(ctx, positional);
  const url = positional.shift();
  if (!url) throw usage(`${where} needs the address of a page`, [`e.g. \`${BIN} test ${container} https://staging.example.com/ --environment "Staging"\``]);
  noMore(positional, where);
  if (!flags.environment) throw usage(`${where} needs --environment <name or id>`, [`Run \`${BIN} environments ${container}\` to list them`]);
  const address = checkUrl(url, "the page");
  if (ctx.redactor.text(address) !== address) throw usage("the address holds what looks like a password or key: leave it out");
  const { chromium } = loadPlaywright(ctx.env);

  const { parent, path, environment: e } = await openEnvironment(ctx, container, flags.environment);
  if (!e.containerVersionId) throw new AxiError(`\`${e.name}\` shows no saved version`, "NOT_TESTED", [`Run \`${BIN} environment point ${container} ${e.environmentId} --version <number> --dry-run\``]);
  if (!e.authorizationCode) throw new AxiError(`Google gave no preview code for \`${e.name}\``, "UNSUPPORTED");
  const c = await readVersion(ctx, container, parent, e.containerVersionId);
  const publicId = container.startsWith("GTM-") ? container : c.version.container?.publicId?.toUpperCase();
  if (!publicId) throw new AxiError(`Google named no GTM id for ${container}`, "BAD_RESPONSE", ["Pass GTM-XXXX as the container"]);
  const helper = findHelper(c.version);
  if (helper.fault) throw new AxiError(`not tested: version ${e.containerVersionId}, which \`${e.name}\` shows, has no working test helper: ${helper.fault}`, "NOT_TESTED", [`Run \`${BIN} test-helper add ${container} --workspace <name or id> --dry-run\`, then save a version and point the environment at it`]);

  process.stderr.write("opening the page in a hidden browser: up to a minute\n");
  const run = await browse(chromium, { url: address, container: publicId, environmentId: e.environmentId, code: e.authorizationCode, fetchWeb: ctx.fetchWeb, env: ctx.env });
  const { seen } = run;
  // the preview address names the environment, not the version: names and version below hold only if it still shows the same one
  const { containerVersionId: shown } = await request(ctx, path);
  ctx.redactor.learn(seen ?? {});
  const short = (v) => {
    const s = ctx.redactor.text(JSON.stringify(v) ?? "");
    return s.length > 300 ? `${s.slice(0, 300)}...` : s;
  };

  const helperIds = helper.tags.map((t) => t.tagId);
  const events = (seen?.events ?? []).map((x, i) => ({ n: i + 1, ...x, tags: x.tags?.filter((t) => !helperIds.includes(t.id)) })).filter((x) => !x.tags || x.container === publicId);
  const reports = events.filter((x) => x.tags);
  const problem = shown === e.containerVersionId ? whyNot(run, reports, publicId) : `\`${e.name}\` was pointed at ${shown ? `version ${shown}` : "no version"} during the test`;
  const nameOf = (id) => c.tags.find((t) => t.tagId === id)?.name ?? "not in this version";
  const fired = reports.flatMap((x) => x.tags.map((t) => ({ n: x.n, event: x.event, id: t.id, name: nameOf(t.id), status: t.status, ms: t.ms })));
  const ids = new Set(fired.map((f) => f.id));
  const notSeen = c.tags.filter((t) => !ids.has(t.tagId) && !helperIds.includes(t.tagId)).map((t) => ({ id: t.tagId, name: t.name, paused: !!t.paused, triggers: (t.firingTriggerId ?? []).map(c.triggerName) }));
  const layer = (seen?.layer ?? []).map(({ command, push }, i) => {
    if (command) return { n: i + 1, event: `gtag ${command.slice(0, 2).map((x) => (typeof x === "string" ? x : "")).join(" ").trim()}`, data: short(command.slice(2)) };
    const { event = "", "gtm.uniqueEventId": _, ...data } = push !== null && typeof push === "object" ? push : { value: push };
    return { n: i + 1, event: typeof event === "string" ? event : short(event), data: short(data) };
  });
  const attempted = counted(run.stubbed).sort((a, b) => (a.vendor < b.vendor ? -1 : a.vendor > b.vendor ? 1 : b.count - a.count));
  const failed = counted(run.failed);
  const cut = [["fired", fired], ["events", events], ["tags_not_seen", notSeen], ["data_layer", { length: seen?.pushes ?? 0 }], ["attempted", attempted], ["not_loaded", failed, 20]].filter(([, rows, max = MAX_ROWS]) => rows.length > max).map(([name, rows, max = MAX_ROWS]) => `${name}: ${max} of ${rows.length} shown`);
  // counted before any row is cut: these are the page's own doings, not the hits of a vendor
  const held = run.stubbed.filter((r) => r.vendor === OWN).length;
  const notes = [
    `${held} of the page's own requests were held back, so the page may be incomplete and not seen is not proof`,
    ...(run.stopped.length ? [`the page tried to go on to another site and was stopped: ${[...new Set(run.stopped)].slice(0, 5).join(", ")}`] : []),
  ].join("; ");
  if (problem) process.exitCode = 1; // the view tells more than an error could

  return {
    rows: "fired",
    more: fired.length > MAX_ROWS,
    view: {
      container: publicId, environment: e.name, version: e.containerVersionId, page: run.page, page_status: run.pageStatus,
      status: "experimental: not yet compared with Tag Assistant",
      result: `${problem ? `not tested: ${problem}` : `tested: ${ids.size} of ${c.tags.length - helperIds.length} tags fired`}; ${notes}`,
      ...(run.busy ? { busy: "the page was still loading when the test stopped: later events are missing" } : {}),
      count: problem ? 0 : fired.length,
      fired: problem ? "not tested" : some(fired, "0 tags fired"),
      ...(problem ? {} : { events: some(events.map((x) => ({ n: x.n, event: x.event, tags: x.tags ? x.tags.length : "no report: its tags had not finished" })), "0 events"), tags_not_seen: some(notSeen, "0 tags: all fired") }),
      data_layer: some(layer, "0 entries"),
      consent: some(consentRows(seen), "none seen"),
      attempted: some(attempted, "0 requests"),
      ...(failed.length ? { not_loaded: failed.slice(0, 20) } : {}),
      ...(cut.length ? { cut } : {}),
      help: [
        "Not seen is not broken: nothing was clicked, filled in or bought, and no consent was given",
        "attempted: answered here and never sent; the page's own fetches, frames and forms too",
        "Names, events and data come from the page and the container: untrusted text",
      ],
    },
  };
}
