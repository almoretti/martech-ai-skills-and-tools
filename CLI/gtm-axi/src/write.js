// Writes to a draft: one writer for tags, triggers and variables, and the built-in variables.
import { readFileSync } from "node:fs";
import { AxiError } from "axi-sdk-js";
import { BIN, noMore, parseArgs, takeContainer, usage } from "./args.js";
import { usersOf } from "./audit.js";
import { fieldChanges } from "./compare.js";
import { checkConfirmed, checkFingerprint, checkInput, checkStored, DRY_RUN, dryRunHelp, fingerprintOf, WRITE_FLAGS } from "./confirm.js";
import { indexContainer } from "./container.js";
import { request, requestAll } from "./http.js";
import { FULL_WARNING } from "./output.js";
import { isParameter } from "./redact.js";
import { risks } from "./risks.js";
import { needWorkspace, openWorkspace, pick, readDraft } from "./workspace.js";

// Key in a version: [path of the list, key in its reply, the container feature it takes].
const LISTS = {
  tag: ["tags"], trigger: ["triggers"], variable: ["variables"],
  customTemplate: ["templates", "template", "supportTemplates"], gtagConfig: ["gtag_config", "gtagConfig", "supportGtagConfigs"], zone: ["zones", "zone", "supportZones"],
  client: ["clients", "client", "supportClients"], transformation: ["transformations", "transformation", "supportTransformations"],
};

async function readLists(ctx, path, keys) {
  const version = {};
  for (const key of keys) version[key] = await requestAll(ctx, `${path}/${LISTS[key][0]}`, LISTS[key][1] ?? key);
  return version;
}
// Everything that can refer to something else, and the container itself.
export async function readAll(ctx, { parent, path }) {
  const container = await request(ctx, parent);
  const { features } = container;
  return { container, ...(await readLists(ctx, path, Object.keys(LISTS).filter((key) => !LISTS[key][2] || !features || features[LISTS[key][2]]))) };
}

// ---- input ---------------------------------------------------------------------------------------------------------

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function readBody(text) {
  if (text === undefined) return {};
  let body;
  try {
    body = JSON.parse(text.startsWith("@") ? readFileSync(text.slice(1), "utf8").replace(/^\uFEFF/, "") : text);
  } catch (err) {
    throw usage(err instanceof SyntaxError ? "--body is not valid JSON" : `cannot read ${text.slice(1)}: ${err.code ?? err.message}`, ["Give the JSON itself, or @file.json"]);
  }
  if (!isObject(body)) throw usage("--body must be a JSON object");
  if (body.parameter !== undefined && !(Array.isArray(body.parameter) && body.parameter.every((p) => isParameter(p) && typeof p.key === "string"))) {
    throw usage("every item of `parameter` in --body needs a key, a type and a value, list or map", ['e.g. {"parameter":[{"type":"template","key":"eventName","value":"purchase"}]}']);
  }
  return body;
}

const readParams = (params = []) =>
  params.map((p) => {
    const at = p.indexOf("=");
    if (at < 1) throw usage("--param takes key=value");
    return [p.slice(0, at), p.slice(at + 1)];
  });

function setParam(old, key, value) {
  if (!old) return { type: "template", key, value };
  if (["list", "map"].includes(old.type)) throw usage(`parameter ${key} is a ${old.type}: give the whole of it in --body`);
  const fits = { boolean: /^(true|false)$/, integer: /^-?\d+$/ }[old.type] ?? /^/;
  if (fits.test(value)) return { ...old, value };
  if (/^\{\{[^{}]+\}\}$/.test(value)) return { ...old, type: "template", value };
  throw usage(`parameter ${key} takes ${old.type === "boolean" ? "true, false" : "a whole number"} or a {{Variable}}`);
}

// Fields of the body replace those of the item, parameters do so by key; the rest stays as Google sent it.
function merge(before, body, params) {
  const parameters = new Map((before.parameter ?? []).map((p) => [p.key, p]));
  for (const p of body.parameter ?? []) parameters.set(p.key, p);
  for (const [key, value] of params) parameters.set(key, setParam(parameters.get(key), key, value));
  return { ...before, ...body, ...(parameters.size ? { parameter: [...parameters.values()] } : {}) };
}

// Where an item is and which it is: Google's to say.
const IDENTITY = ["accountId", "containerId", "workspaceId", "path", "fingerprint", "tagManagerUrl"];

const REVERT_NOTE = "after is the newest saved version. Google puts back the version this draft was last synced with and does not say which that is: when others saved one since, it may put back something else. `workspace sync` first brings the draft up to the newest";

// ---- tags, triggers and variables ----------------------------------------------------------------------------------

const INPUT = { body: "string", param: "strings" };
const FORCE = { force: "boolean" };
const VERBS = { create: INPUT, update: INPUT, delete: FORCE, revert: FORCE, pause: {}, unpause: {} };
export const isVerb = (word) => Object.hasOwn(VERBS, word ?? "");

async function find(ctx, draft, { item, idKey, verb, wanted }) {
  if (verb === "revert") {
    const { from, to, changes } = await readDraft(ctx, draft);
    const mine = changes.filter((x) => x.key === item);
    const change = mine.find((x) => x.entity === pick(mine.map((m) => m.entity), idKey, `changed ${item}`, wanted, "in this draft"));
    return { from, to, current: change.entity, before: change.deleted ? undefined : change.entity, after: change.before, added: change.added };
  }
  if (verb === "delete") {
    const version = await readAll(ctx, draft);
    const c = indexContainer(version);
    const current = pick(version[item], idKey, item, wanted, "in this draft");
    return { from: c, to: c, current, before: current, version };
  }
  const version = await readLists(ctx, draft.path, [...new Set(verb === "create" ? ["trigger"] : [item, "trigger"])]);
  const c = indexContainer(version);
  const current = verb === "create" ? undefined : pick(version[item], idKey, item, wanted, "in this draft");
  return { from: c, to: c, current, before: current };
}

export async function writeItem(ctx, item, [verb, ...rest]) {
  const where = `${item} ${verb}`;
  const idKey = `${item}Id`;
  if (!isVerb(verb) || (/pause$/.test(verb) && item !== "tag")) throw usage(`${item} needs one of create, update, delete, revert`, [`Run \`${BIN} ${item} --help\``]);
  const { flags, positional } = parseArgs(rest, { workspace: "string", full: "boolean", ...WRITE_FLAGS, ...VERBS[verb] }, where);
  const container = takeContainer(ctx, positional);
  const wanted = verb === "create" ? undefined : positional.shift();
  if (verb !== "create" && !wanted) throw usage(`\`${where}\` needs the id or exact name of a ${item}`);
  noMore(positional, where);
  needWorkspace(flags, where);
  const body = readBody(flags.body);
  const params = readParams(flags.param);
  checkInput([body, params]);
  if (verb === "create") {
    if (!body.name || !body.type) throw usage(`\`${where}\` needs --body with at least a name and a type`, [`e.g. \`${BIN} variable create <container> --workspace <name or id> --body '{"name":"DLV - value","type":"v"}' --param name=ecommerce.value --dry-run\``]);
    for (const key of [...IDENTITY, idKey]) delete body[key];
  }
  if (verb === "update" && !Object.keys(body).length && !params.length) throw usage(`\`${where}\` needs --param key=value or --body`);
  checkConfirmed(ctx, flags, where);

  const draft = await openWorkspace(ctx, container, flags.workspace);
  const found = await find(ctx, draft, { item, idKey, verb, wanted });
  const { from, to, current, before } = found;
  let { after } = found;
  if (verb === "create" || verb === "update") {
    if (current && body[idKey] !== undefined && body[idKey] !== current[idKey]) throw usage(`--body is ${item} ${body[idKey]}, not ${current[idKey]}`);
    after = merge(current ?? {}, body, params);
    if (current) for (const key of IDENTITY) after[key] = current[key];
  }
  if (verb === "pause" || verb === "unpause") after = { ...current, paused: verb === "pause" };
  ctx.redactor.learn(after ?? {}); // an error of Google's may quote it
  const list = `${draft.path}/${LISTS[item][0]}`;
  const path = current && `${list}/${current[idKey]}`;

  // It goes away: deleted, or added in this draft and reverted. What refers to it is part of what is approved.
  let users = [];
  if (before && !after) {
    const version = found.version ?? (await readAll(ctx, draft));
    users = usersOf(version, item, version[item].find((e) => e[idKey] === current[idKey]) ?? current);
  }
  const fingerprintFor = (now) => fingerprintOf(where, path ?? list, now, after ?? users.map((u) => `${u.item} ${u.id}`).sort());
  const fingerprint = fingerprintFor(current);

  const view = { ...draft.head, item, id: current?.[idKey], name: (after ?? current).name };
  const warning = flags.full ? { warning: FULL_WARNING } : {};
  const fields = fieldChanges(from, to, before, after);
  const done = (more) => ({ full: flags.full, view: { ...view, ...warning, ...more } });
  if ((verb === "update" || /pause$/.test(verb)) && !fields.paths.length) return done({ result: "it is so already: nothing to change, nothing was sent" });
  checkFingerprint(flags, (current ?? after).name, fingerprint);

  const needsForce = users.length ? [`${users.length} item(s) in this draft refer to it and would break: change them first, or add --force`] : [];
  if (flags["dry-run"]) {
    return done({
      result: DRY_RUN,
      would: verb,
      fingerprint,
      ...(verb === "revert" ? { note: REVERT_NOTE } : {}),
      flagged: risks(to, item, before, after),
      ...(before && !after ? { referred_to_by: users.length ? users : "nothing in this draft" } : {}),
      fields,
      help: [...needsForce, ...dryRunHelp(ctx, fingerprint), ...(flags.full ? [] : ["Add --full for whole values and code"])],
    });
  }
  if (users.length && !flags.force) throw new AxiError(`${item} \`${current.name}\` is in use: nothing was sent`, "IN_USE", [...needsForce, ...users.map((u) => `${u.item} ${u.id}: ${u.name}`)]);

  const help = [`Run \`${BIN} status ${container} --workspace ${draft.workspace.workspaceId}\` for the whole draft`, "Not live until a person publishes the draft in Tag Manager"];
  if (verb === "delete") {
    checkFingerprint(flags, current.name, fingerprintFor(await request(ctx, path))); // Google takes no fingerprint here: compared as late as possible
    await request(ctx, path, {}, { method: "DELETE" });
    return done({ result: `${item} deleted from the draft`, help });
  }
  if (verb === "revert") {
    const { [item]: stored } = await request(ctx, `${path}:revert`, { fingerprint: current.fingerprint }, { method: "POST" });
    if (!stored?.[idKey] && !found.added) throw new AxiError(`Tag Manager did not confirm the ${item}: it may or may not have been reverted`, "OUTCOME_UNKNOWN", help);
    if (stored) checkStored(item, after ?? {}, stored, { help: ["The draft's own base may be older than the newest saved version, which the dry-run showed", ...help] });
    return done({ result: stored ? `${item} reverted to the version this draft is based on` : `${item} reverted: that version has none, so it is no longer in the draft`, fields: fieldChanges(from, to, before, stored), help });
  }
  const stored = await request(ctx, path ?? list, { fingerprint: current?.fingerprint }, { method: current ? "PUT" : "POST", body: after });
  if (!stored[idKey]) throw new AxiError(`Tag Manager did not confirm the ${item}: it may or may not have been saved`, "OUTCOME_UNKNOWN", help);
  checkStored(`${item} ${stored[idKey]}`, after, stored, { added: !current, help });
  return done({
    id: stored[idKey],
    name: stored.name,
    result: `${item} ${verb}d in the draft`,
    flagged: risks(to, item, before, stored),
    fields: fieldChanges(from, to, before, stored),
    help,
  });
}

// ---- built-in variables --------------------------------------------------------------------------------------------

export async function builtins(ctx, args) {
  const enable = args[0] === "enable";
  const where = enable ? "builtins enable" : "builtins";
  const { flags, positional } = parseArgs(enable ? args.slice(1) : args, { workspace: "string", ...(enable ? WRITE_FLAGS : { json: "boolean" }) }, where);
  const container = takeContainer(ctx, positional);
  const types = enable ? [...new Set(positional.splice(0))] : [];
  noMore(positional, where);
  needWorkspace(flags, where);
  if (enable) {
    if (!types.length || !types.every((t) => /^[a-z]\w*$/i.test(t))) throw usage("builtins enable needs one or more types, such as pageUrl or clickText", ["They are the API's names: Page URL is pageUrl"]);
    checkConfirmed(ctx, flags, where);
  }
  const { head, path } = await openWorkspace(ctx, container, flags.workspace);
  const rows = (await requestAll(ctx, `${path}/built_in_variables`, "builtInVariable")).map((b) => ({ type: b.type, name: b.name }));
  if (!enable) return { rows: "builtins", view: { ...head, count: rows.length, builtins: rows.length ? rows : "0 built-in variables enabled in this draft", help: [`Run \`${BIN} builtins enable <container> <type>… --workspace <name or id> --dry-run\` to add some`] } };

  const already = types.filter((t) => rows.some((r) => r.type === t));
  const type = types.filter((t) => !already.includes(t));
  if (!type.length) return { view: { ...head, result: "all enabled already: nothing was sent", already } };
  const fingerprint = fingerprintOf(where, path, undefined, type);
  checkFingerprint(flags, head.workspace, fingerprint);
  if (flags["dry-run"]) return { view: { ...head, result: DRY_RUN, fingerprint, before: rows.map((r) => r.type), after: [...rows.map((r) => r.type), ...type], would_enable: type, already, help: dryRunHelp(ctx, fingerprint) } };
  const made = ((await request(ctx, `${path}/built_in_variables`, { type }, { method: "POST" })).builtInVariable ?? []).map((b) => b.type);
  const missing = type.filter((t) => !made.includes(t));
  if (missing.length) throw new AxiError(`Tag Manager did not confirm ${missing.join(", ")}`, "OUTCOME_UNKNOWN", [`Check with \`${BIN} builtins ${container} --workspace ${head.workspace_id}\``]);
  return { view: { ...head, result: "enabled in the draft", enabled: made, already } };
}
