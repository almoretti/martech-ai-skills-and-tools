// `test-helper add` and `remove`: puts the parts of the test helper into a draft and takes them out again.
import { AxiError } from "axi-sdk-js";
import { BIN, noMore, parseArgs, takeContainer, usage } from "./args.js";
import { usersOf } from "./audit.js";
import { fieldChanges } from "./compare.js";
import { checkConfirmed, checkFingerprint, checkStored, DRY_RUN, dryRunHelp, fingerprintOf, storedOtherwise, WRITE_FLAGS } from "./confirm.js";
import { indexContainer } from "./container.js";
import { bodies, essence, findHelper, HELPER, isOurs } from "./helper-template.js";
import { request } from "./http.js";
import { FULL_WARNING } from "./output.js";
import { needWorkspace, openWorkspace } from "./workspace.js";
import { readAll } from "./write.js";

// In the order they are made: the tag needs the other two. They go in the opposite order.
const PARTS = [["customTemplate", "template", "templates", "templateId"], ["trigger", "trigger", "triggers", "triggerId"], ["tag", "tag", "tags", "tagId"]];
const FOR_VISITORS = "nothing: the tag calls a function that only the browser of `gtm-axi test` has";

const settings = (key, e) => (key === "customTemplate" ? essence(e) : e); // what is compared of a part

// Runs the steps one by one; when one fails, the error says what was done before it.
async function each(steps, repeat) {
  const done = [];
  for (const { label, run } of steps) {
    try {
      done.push({ ...label, ...(await run()) });
    } catch (err) {
      const so_far = done.length ? done.map((d) => `${d.item} ${d.id} ${d.result}`).join(", ") : "nothing";
      throw new AxiError(`${label.item}: ${err.message}. Done before that: ${so_far}`, err.code ?? "UNKNOWN", [...(err.suggestions ?? []), repeat]);
    }
  }
  return done;
}

async function add(ctx, container, flags, draft, version) {
  const other = (version.container.usageContext ?? []).filter((x) => x !== "web");
  if (other.length || version.container.features?.supportTemplates === false) throw new AxiError(`the test helper works in web containers only${other.length ? `; this one is for ${other.join(", ")}` : ""}`, "UNSUPPORTED");
  const strangers = PARTS.flatMap(([key, item, , idKey]) => (version[key] ?? []).filter((e) => e.name === HELPER && !isOurs(e)).map((e) => `${item} ${e[idKey]}`));
  if (strangers.length) throw new AxiError(`something else is called \`${HELPER}\` already: ${strangers.join(", ")}`, "ALREADY_EXISTS", ["It lacks this tool's mark in its notes, so it is left alone: rename it first"]);

  const found = findHelper(version);
  const missing = PARTS.filter(([, , list]) => !found[list].length);
  const redo = `Run \`${BIN} test-helper remove ${container} --workspace ${draft.workspace.workspaceId} --dry-run\`, then add it again`;
  if (found.tags.length && found.fault) throw new AxiError(`the test helper is in this draft but cannot work: ${found.fault}`, "ALREADY_EXISTS", [redo]);
  if (!missing.length) return { result: "it is there already: nothing was sent" };

  const ids = { containerId: draft.workspace.containerId, templateId: found.templates[0]?.templateId, triggerId: found.triggers[0]?.triggerId };
  const unknown = { templateId: "<id of the new template>", triggerId: "<id of the new trigger>" };
  // One for each part: which it is when it is there already, else what would be sent. A part approved as new that is there now,
  // as when the first try broke off, passes when it is what was approved, so that the same command can finish.
  const known = flags.fingerprint?.split("-") ?? [];
  const fingerprint = PARTS.map(([key, , list, idKey], i) => {
    const [e] = found[list];
    const body = bodies[key]({ ...ids, ...unknown });
    const asNew = fingerprintOf("test-helper add", `${draft.path}/${list}`, undefined, body);
    if (!e || (known[i] === asNew && !storedOtherwise(settings(key, body), settings(key, e)).length)) return asNew;
    return fingerprintOf("test-helper add", `${draft.path}/${list}/${e[idKey]}`, e);
  }).join("-");
  checkFingerprint(flags, draft.workspace.name, fingerprint);
  if (flags["dry-run"]) {
    const nowhere = indexContainer({});
    const planned = { ...ids, templateId: ids.templateId ?? unknown.templateId, triggerId: ids.triggerId ?? unknown.triggerId };
    return { result: DRY_RUN, fingerprint, for_visitors: FOR_VISITORS, parts: missing.map(([key, item]) => ({ would: "create", item, name: HELPER, fields: fieldChanges(nowhere, nowhere, undefined, bodies[key](planned)) })), help: [...dryRunHelp(ctx, fingerprint), ...(flags.full ? [] : ["Add --full for the template's code"])] };
  }
  const steps = missing.map(([key, item, list, idKey]) => ({
    label: { item },
    async run() {
      const body = bodies[key](ids);
      const made = await request(ctx, `${draft.path}/${list}`, {}, { method: "POST", body });
      if (!made[idKey]) throw new AxiError("Tag Manager did not confirm it: it may or may not have been made", "OUTCOME_UNKNOWN");
      ids[idKey] = made[idKey];
      if (!isOurs(made)) throw new AxiError(`Tag Manager made ${item} ${made[idKey]}, but not as asked: its name or the mark in its ${key === "customTemplate" ? "templateData" : "notes"} differs`, "NOT_SAVED", [redo]);
      checkStored(`${item} ${made[idKey]}`, settings(key, body), settings(key, made), { added: true, help: [redo] });
      return { id: made[idKey], result: "made" };
    },
  }));
  const parts = await each(steps, `Repeat the same command to make what is missing, or run \`${BIN} test-helper remove ${container} --workspace ${draft.workspace.workspaceId} --dry-run\``);
  return {
    result: "the test helper is in the draft",
    for_visitors: FOR_VISITORS,
    parts,
    help: [`Next: \`${BIN} version create\`, \`${BIN} environment point\`, then \`${BIN} test ${container} <url> --environment <name>\``, `Afterwards: \`${BIN} test-helper remove ${container} --workspace <name or id> --dry-run\`, before the version meant for Live`],
  };
}

async function remove(ctx, container, flags, draft, version) {
  const found = findHelper(version);
  const parts = PARTS.toReversed().flatMap(([key, item, list, idKey]) => found[list].map((e) => ({ key, item, id: e[idKey], e, path: `${draft.path}/${list}/${e[idKey]}` })));
  if (!parts.length) return { result: "no part of the test helper is in this draft: nothing was sent" };

  const c = indexContainer(version);
  const templateUsers = ({ e }) => [["tag", "tagId"], ["variable", "variableId"]].flatMap(([key, idKey]) => (version[key] ?? []).filter((x) => c.templateOf(x) === e).map((x) => ({ item: key, id: x[idKey], name: x.name })));
  const users = parts.flatMap((p) => (p.key === "customTemplate" ? templateUsers(p) : usersOf(version, p.key, p.e))).filter((u) => !parts.some((p) => p.item === u.item && p.id === u.id));
  if (users.length) throw new AxiError("something else in this draft uses the test helper: nothing was sent", "IN_USE", users.map((u) => `${u.item} ${u.id}: ${u.name}`));

  const partOf = (path, e) => fingerprintOf("test-helper remove", path, e);
  const fingerprint = parts.map((p) => partOf(p.path, p.e)).join("-");
  if (flags["dry-run"]) return { result: DRY_RUN, fingerprint, parts: parts.map(({ item, id }) => ({ would: "delete", item, id, name: HELPER })), help: dryRunHelp(ctx, fingerprint) };
  // Of the parts that are left, so that the same command can finish what broke off.
  const known = flags.fingerprint.split("-");
  const check = (path, e) => {
    if (!isOurs(e) || !known.includes(partOf(path, e))) throw new AxiError("it changed since that dry-run and was not deleted", "CHANGED_SINCE", ["Run it with --dry-run again, look at the change and use the new fingerprint"]);
  };
  parts.forEach((p) => check(p.path, p.e));
  const steps = parts.map(({ item, id, path }) => ({
    label: { item, id },
    async run() {
      try {
        check(path, await request(ctx, path)); // Google takes no fingerprint here: compared as late as possible
        await request(ctx, path, {}, { method: "DELETE" });
      } catch (err) {
        if (err.code !== "HTTP_404") throw err;
        return { result: "gone already" };
      }
      return { result: "deleted" };
    },
  }));
  return {
    result: "the test helper is out of the draft",
    parts: await each(steps, "Repeat the same command: it deletes what is left"),
    help: ["Versions saved while it was there still hold it, and so does an environment that shows one"],
  };
}

const ACTIONS = { add, remove };
export async function testHelper(ctx, [action, ...rest]) {
  if (!Object.hasOwn(ACTIONS, action ?? "")) throw usage("test-helper needs add or remove", [`Run \`${BIN} test-helper --help\``]);
  const where = `test-helper ${action}`;
  const { flags, positional } = parseArgs(rest, { ...WRITE_FLAGS, workspace: "string", ...(action === "add" ? { full: "boolean" } : {}) }, where);
  const container = takeContainer(ctx, positional);
  noMore(positional, where);
  needWorkspace(flags, where);
  checkConfirmed(ctx, flags, where);
  const draft = await openWorkspace(ctx, container, flags.workspace);
  const view = await ACTIONS[action](ctx, container, flags, draft, await readAll(ctx, draft));
  return { full: flags.full, view: { ...draft.head, status: "experimental", ...(flags.full ? { warning: FULL_WARNING } : {}), ...view } };
}
