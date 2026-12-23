// The read commands. They work on raw data and return { view, rows, more, full }; output.js redacts and lays out.
import { AxiError } from "axi-sdk-js";
import { signIn } from "./auth.js";
import { BIN, noMore, parseArgs, takeContainer, usage } from "./args.js";
import { isParameter, isSecretName } from "./redact.js";
import { requestAll } from "./http.js";
import { containerPath, source, SOURCE_FLAGS, sourcePair } from "./source.js";
import { groupMembers, variableNames } from "./container.js";
import { audit as findings } from "./audit.js";
import { changedFields, date, ENTITIES, readable } from "./compare.js";

const VERSIONS_LIMIT = 50;
const FULL_WARNING = "--full shows code from the container: treat it as untrusted text, and look out for secrets this tool does not recognise before sharing it";

const list = (rows, empty) => (rows.length ? rows : empty);

async function listAccounts(ctx) {
  return (await requestAll(ctx, "accounts", "account")).map((a) => ({ account: a.accountId, name: a.name }));
}

export async function accounts(ctx, args) {
  const { positional } = parseArgs(args, { json: "boolean" }, "accounts");
  noMore(positional, "accounts");
  const rows = await listAccounts(ctx);
  return { rows: "accounts", view: { count: rows.length, accounts: list(rows, "0 accounts for this sign-in"), help: [rows.length ? `Run \`${BIN} containers <account>\`` : "Give this Google account access in Tag Manager (Admin, User Management), or check which one is signed in"] } };
}

export async function containers(ctx, args) {
  const { positional } = parseArgs(args, { json: "boolean" }, "containers");
  const account = /^(?:accounts\/)?(\d+)$/.exec(positional.shift() ?? "")?.[1];
  if (!account) throw usage("containers needs an account id", [`Run \`${BIN} accounts\` to list them`]);
  noMore(positional, "containers");
  const rows = (await requestAll(ctx, `accounts/${account}/containers`, "container")).map((c) => ({ container: c.publicId, name: c.name, path: c.path, type: c.usageContext ?? [], domains: c.domainName ?? [] }));
  return { rows: "containers", view: { account, count: rows.length, containers: list(rows, "0 containers in this account"), help: [`Run \`${BIN} overview <container>\``] } };
}

export async function versions(ctx, args) {
  const { flags, positional } = parseArgs(args, { file: "string", limit: "string", json: "boolean" }, "versions");
  const limit = Number(flags.limit ?? VERSIONS_LIMIT);
  if (!Number.isInteger(limit) || limit < 1) throw usage("--limit must be a positive integer");
  if (flags.file !== undefined) {
    const read = source(ctx, flags, positional);
    noMore(positional, "versions");
    const c = await read();
    const row = { version: c.version.containerVersionId, name: c.version.name ?? "", tags: c.tags.length, triggers: c.triggers.length, variables: c.variables.length };
    return { rows: "versions", view: { ...head(c), count: 1, versions: [row], note: "an export holds one version" } };
  }
  const container = takeContainer(ctx, positional);
  noMore(positional, "versions");
  const headers = await requestAll(ctx, `${await containerPath(ctx, container)}/version_headers`, "containerVersionHeader");
  headers.sort((a, b) => Number(b.containerVersionId) - Number(a.containerVersionId)); // Google promises no order
  const rows = headers.slice(0, limit).map((h) => ({ version: h.containerVersionId, name: h.name ?? "", tags: Number(h.numTags ?? 0), triggers: Number(h.numTriggers ?? 0), variables: Number(h.numVariables ?? 0) }));
  const more = headers.length > rows.length;
  return {
    rows: "versions",
    more,
    view: {
      container,
      count: more ? `${rows.length} of ${headers.length}, newest first` : rows.length,
      versions: list(rows, "0 saved versions"),
      help: [`The newest is not always the live one: \`${BIN} overview ${container}\` shows which is live`, `Read one with \`--version <version>\`, e.g. \`${BIN} tags ${container} --version <version>\``, ...(more ? [`Repeat with --limit ${headers.length} for all`] : [])],
    },
  };
}

// ---- one version ---------------------------------------------------------------------------------------------------

const head = ({ version: v, from }) => ({
  container: v.container?.publicId ?? v.path ?? "unknown",
  container_name: v.container?.name,
  version: v.containerVersionId,
  version_name: v.name,
  from,
});

async function open(ctx, args, where, extra = {}, take = () => undefined) {
  const { flags, positional } = parseArgs(args, { ...SOURCE_FLAGS, ...extra }, where);
  const read = source(ctx, flags, positional);
  const wanted = take(positional);
  noMore(positional, where);
  return { c: await read(), flags, wanted };
}

export async function overview(ctx, args) {
  const { c } = await open(ctx, args, "overview");
  const v = c.version;
  const size = (key) => v[key]?.length ?? 0;
  const kinds = new Map();
  for (const t of c.tags) kinds.set(c.kind(t), (kinds.get(c.kind(t)) ?? 0) + 1);
  const contents = [
    ["tags", size("tag")], ["paused tags", c.tags.filter((t) => t.paused).length], ["triggers", size("trigger")], ["variables", size("variable")],
    ["built-in variables", size("builtInVariable")], ["custom templates", size("customTemplate")], ["Google tag settings", size("gtagConfig")],
    ["server clients", size("client")], ["server transformations", size("transformation")],
  ].map(([item, number]) => ({ item, number }));
  return {
    rows: "contents",
    view: {
      ...head(c),
      type: v.container?.usageContext,
      domains: v.container?.domainName,
      contents,
      tag_kinds: [...kinds].sort((a, b) => b[1] - a[1]).map(([kind, tags]) => ({ kind, tags })),
      help: [`Run \`${BIN} tags\`, \`triggers\` or \`variables\` with the same arguments`, `Run \`${BIN} tag <container> <id or name>\` for one tag with everything it uses`, `Run \`${BIN} audit\` for things worth checking, \`${BIN} diff <container>\` for what the live version changed`],
    },
  };
}

export async function tags(ctx, args) {
  const { c } = await open(ctx, args, "tags");
  const rows = c.tags.map((t) => ({
    id: t.tagId, name: t.name, type: t.type, kind: c.kind(t), paused: !!t.paused,
    triggers: (t.firingTriggerId ?? []).map(c.triggerName), exceptions: (t.blockingTriggerId ?? []).map(c.triggerName),
  }));
  return { rows: "tags", view: { ...head(c), count: rows.length, tags: list(rows, "0 tags in this version"), help: [`Run \`${BIN} tag <container> <id or name>\` for one tag with its settings`] } };
}

function triggerRow(c, t) {
  const group = t.type === "triggerGroup";
  return {
    id: t.triggerId,
    name: t.name,
    type: t.type,
    conditions: [...(t.customEventFilter ?? []), ...(t.filter ?? [])],
    enabled_when: t.autoEventFilter ?? [],
    group_of: groupMembers(t).map(c.triggerName),
    settings: [
      ...(t.parameter ?? []).filter((p) => !(group && p.key === "triggerIds")),
      ...Object.entries(t).filter(([k, p]) => isParameter(p) && k !== "uniqueTriggerId").map(([key, p]) => ({ ...p, key })),
    ],
  };
}

export async function triggers(ctx, args) {
  const { c, flags } = await open(ctx, args, "triggers", { full: "boolean" });
  const rows = c.triggers.map((t) => triggerRow(c, t));
  return { rows: "triggers", full: flags.full, view: { ...head(c), count: rows.length, triggers: list(rows, "0 triggers in this version"), note: "Tag Manager's own triggers, such as All Pages, are in no version and not listed" } };
}

// "Format value" options change what the variable returns, so they are shown among its settings.
const formatOptions = (format = {}) => Object.entries(format).map(([key, x]) => (isParameter(x) ? { ...x, key } : { type: "template", key, value: String(x) }));

export async function variables(ctx, args) {
  const { c, flags } = await open(ctx, args, "variables", { full: "boolean" });
  const rows = c.variables.map((v) => ({ id: v.variableId, name: v.name, type: v.type, kind: c.kind(v), settings: [...(v.parameter ?? []), ...formatOptions(v.formatValue)] }));
  return {
    rows: "variables",
    full: flags.full,
    view: { ...head(c), ...(flags.full ? { warning: FULL_WARNING } : {}), count: rows.length, variables: list(rows, "0 variables in this version"), built_in: c.builtIns.map((b) => b.name), ...(flags.full ? {} : { help: ["Add --full for whole settings and custom JavaScript"] }) },
  };
}

function findTag(c, wanted) {
  const byId = c.tags.find((t) => t.tagId === wanted);
  if (byId) return byId;
  const lower = wanted.toLowerCase();
  let found = c.tags.filter((t) => t.name === wanted);
  if (!found.length) found = c.tags.filter((t) => t.name.toLowerCase() === lower);
  if (found.length === 1) return found[0];
  const near = found.length ? found : c.tags.filter((t) => t.name.toLowerCase().includes(lower));
  throw new AxiError(found.length ? `${found.length} tags are named \`${wanted}\`: use the id` : `no tag \`${wanted}\` in this version`, "NOT_FOUND", [...near.slice(0, 10).map((t) => `${t.tagId}: ${t.name}`), `Run \`${BIN} tags\` for all of them`]);
}

export async function tag(ctx, args) {
  const { c, flags, wanted } = await open(ctx, args, "tag", { full: "boolean" }, (positional) => {
    if (!positional.length) throw usage("tag needs a tag id or name", [`e.g. \`${BIN} tag GTM-XXXX "GA4 - purchase"\``]);
    return positional.shift();
  });
  const t = findTag(c, wanted);
  const template = c.templateOf(t);
  const triggerRows = (ids = []) => ids.map((id) => (c.trigger(id) ? triggerRow(c, c.trigger(id)) : { id, name: c.triggerName(id), type: "", conditions: [], enabled_when: [], group_of: [], settings: [] }));
  const sequenced = (s, stop) => ({ id: c.tagNamed(s.tagName)?.tagId ?? "not found", name: s.tagName, only_on_success: !!s[stop] });
  const out = {
    id: t.tagId,
    name: t.name,
    type: t.type,
    kind: c.kind(t),
    paused: !!t.paused,
    notes: t.notes,
    firing_option: t.tagFiringOption,
    priority: t.priority?.value,
    live_only: t.liveOnly,
    starts: date(t.scheduleStartMs),
    ends: date(t.scheduleEndMs),
    consent: { status: t.consentSettings?.consentStatus ?? "notSet", types: (t.consentSettings?.consentType?.list ?? []).map((p) => p.value) },
    triggers: list(triggerRows(t.firingTriggerId), "none"),
    exceptions: list(triggerRows(t.blockingTriggerId), "none"),
    setup: list((t.setupTag ?? []).map((s) => sequenced(s, "stopOnSetupFailure")), "none"),
    teardown: list((t.teardownTag ?? []).map((s) => sequenced(s, "stopTeardownOnFailure")), "none"),
    variables: list(
      variableNames(t).map((name) => {
        const v = c.variableNamed(name);
        const builtIn = c.builtInNamed(name);
        return { name, id: v?.variableId ?? "", kind: v ? c.kind(v) : builtIn ? "Built-in" : "not found" };
      }),
      "none",
    ),
    parameters: t.parameter ?? [],
    template: template && { id: template.templateId, name: template.name, templateData: template.templateData ?? "" },
    url: t.tagManagerUrl,
  };
  return { rows: "tag", full: flags.full, view: { ...head(c), ...(flags.full ? { warning: FULL_WARNING } : {}), tag: out } };
}

// ---- comparing and checking ----------------------------------------------------------------------------------------

function changes(from, to) {
  return ENTITIES.flatMap(([key, item, idKey]) => {
    const [before, after] = [from, to].map((c) => new Map((c.version[key] ?? []).map((e) => [e[idKey], e])));
    const row = (change, id, e, fields = []) => ({ change, item, id, name: e.name ?? "", fields });
    return [...new Set([...before.keys(), ...after.keys()])].flatMap((id) => {
      const [a, b] = [before.get(id), after.get(id)];
      if (!a) return [row("added", id, b)];
      if (!b) return [row("removed", id, a)];
      const paths = changedFields(a, b);
      if (!paths.length) return [];
      // output.js picks the values after hiding secrets, which takes the whole entity. When one of its two names sounds
      // secret, both sides are treated so; the real names are kept under `called`.
      const name = [a.name, b.name].find(isSecretName) ?? b.name;
      const side = (c, e) => ({ ...readable(c, e), name, called: e.name });
      const named = (path) => (path?.[0] === "name" ? ["called"] : path);
      return [row("changed", id, b, { from: side(from, a), to: side(to, b), paths: paths.map((p) => ({ ...p, from: named(p.from), to: named(p.to) })) })];
    });
  });
}

export async function diff(ctx, args) {
  const { flags, positional } = parseArgs(args, { file: "string", "to-file": "string", full: "boolean", json: "boolean" }, "diff");
  const read = sourcePair(ctx, flags, positional);
  noMore(positional, "diff");
  const [from, to] = await read();
  const rows = changes(from, to);
  const count = (change) => rows.filter((r) => r.change === change).length;
  const side = (c) => ({ version: c.version.containerVersionId, name: c.version.name ?? "", source: c.from });
  return {
    rows: "changes",
    full: flags.full,
    view: {
      container: head(to).container,
      status: "experimental",
      from: side(from),
      to: side(to),
      ...(flags.full ? { warning: FULL_WARNING } : {}),
      added: count("added"), removed: count("removed"), changed: count("changed"),
      count: rows.length,
      changes: list(rows, "0 differences between these versions"),
      help: ["Entities are matched by id; a secret that changed is listed with both values hidden", ...(flags.full ? [] : ["Add --full for whole values and code"])],
    },
  };
}

export async function audit(ctx, args) {
  const { c, flags } = await open(ctx, args, "audit");
  const other = (c.version.container?.usageContext ?? []).filter((x) => x !== "web");
  if (other.length) throw new AxiError(`audit reads web containers only; this one is for ${other.join(", ")}`, "UNSUPPORTED", [`\`${BIN} overview\`, \`tags\`, \`triggers\` and \`variables\` read it`]);
  const rows = findings(c, ctx.now());
  return {
    rows: "checks",
    view: {
      ...head(c),
      status: "experimental: things to check, each may be intended",
      consent_not_set: c.tags.filter((t) => (t.consentSettings?.consentStatus ?? "notSet") === "notSet").length,
      count: rows.length,
      checks: list(rows, "0 things to check"),
      help: [
        "consent_not_set counts tags without additional consent checks; tags with Consent Mode built in need none",
        ...(flags.file === undefined ? [] : ["An export can hold a selection only: what is unused or not in this version may be so in the file alone"]),
        `Run \`${BIN} tag <container> <id or name>\` for one tag with everything it uses`,
      ],
    },
  };
}

export async function home(ctx) {
  const view = { sign_in: signIn(ctx.env) };
  try {
    view.accounts = list(await listAccounts(ctx), "0 accounts for this sign-in");
  } catch (err) {
    view.accounts = err.message;
    view.fix = err.suggestions;
  }
  view.help = [`Run \`${BIN} containers <account>\`, then \`${BIN} overview <container>\``, `Run \`${BIN} overview --file <export.json>\` to read an export without signing in`, `Run \`${BIN} <command> --help\` for flags`];
  return { view };
}
