// Workspaces, Tag Manager's drafts: finding one, what it changes, and creating, renaming and syncing it.
import { AxiError } from "axi-sdk-js";
import { BIN, noMore, parseArgs, takeContainer, usage } from "./args.js";
import { ENTITIES, fieldChanges } from "./compare.js";
import { indexContainer } from "./container.js";
import { hasHelper, HELPER_WARNING } from "./helper-template.js";
import { request, requestAll } from "./http.js";
import { FULL_WARNING } from "./output.js";
import { risks } from "./risks.js";
import { containerPath } from "./source.js";
import { canonicalText, checkConfirmed, checkFingerprint, checkInput, checkStored, DRY_RUN, dryRunHelp, fingerprintOf, WRITE_FLAGS } from "./confirm.js";

// The one with this id or exactly this name.
export function pick(list, idKey, what, wanted, where) {
  const found = list.filter((e) => e[idKey] === wanted || e.name === wanted);
  if (found.length === 1) return found[0];
  const near = found.length ? found : list.filter((e) => e.name?.toLowerCase().includes(wanted.toLowerCase()));
  throw new AxiError(found.length ? `\`${wanted}\` means ${found.length} ${what}s: use an id that is no other one's name` : `no ${what} \`${wanted}\` ${where} (names must match exactly)`, "NOT_FOUND", near.slice(0, 10).map((e) => `${e[idKey]}: ${e.name}`));
}

const listWorkspaces = (ctx, path) => requestAll(ctx, `${path}/workspaces`, "workspace");
const link = (w) => w.tagManagerUrl ?? `https://tagmanager.google.com/#/container/accounts/${w.accountId}/containers/${w.containerId}/workspaces/${w.workspaceId}`;

export async function openWorkspace(ctx, container, wanted) {
  const parent = await containerPath(ctx, container);
  const workspace = pick(await listWorkspaces(ctx, parent), "workspaceId", "workspace", wanted, `in ${container}`);
  return { parent, workspace, path: `${parent}/workspaces/${workspace.workspaceId}`, head: { container, workspace: workspace.name, workspace_id: workspace.workspaceId, link: link(workspace) } };
}

export function needWorkspace(flags, where) {
  if (!flags.workspace) throw usage(`\`${where}\` needs --workspace <name or id>`, [`Run \`${BIN} workspaces\` to list them`]);
}

export async function workspaces(ctx, args) {
  const { positional } = parseArgs(args, { json: "boolean" }, "workspaces");
  const container = takeContainer(ctx, positional);
  noMore(positional, "workspaces");
  const rows = (await listWorkspaces(ctx, await containerPath(ctx, container))).map((w) => ({ id: w.workspaceId, name: w.name, description: w.description ?? "", link: link(w) }));
  return { rows: "workspaces", view: { container, count: rows.length, workspaces: rows.length ? rows : "0 workspaces", help: [`Run \`${BIN} status ${container} --workspace <name or id>\` for what one changes`] } };
}

// ---- what a draft changes ------------------------------------------------------------------------------------------

const entityOf = (change) => {
  const [key, item, idKey] = ENTITIES.find(([k]) => change?.[k]) ?? [];
  return key && { key, item, idKey, id: change[key][idKey], entity: change[key], added: change.changeStatus === "added", deleted: change.changeStatus === "deleted" };
};

// A draft and the newest saved version. Google gives a draft no fingerprint that covers its items, so `content` stands in
// for it: all of every changed item and conflict, their own fingerprints included, in any order, and which version that is.
// Kinds of items this tool does not know count too.
export async function readState(ctx, { parent, path }) {
  let version = {};
  try {
    const { containerVersionId } = await request(ctx, `${parent}/version_headers:latest`);
    version = await request(ctx, `${parent}/versions/${containerVersionId}`);
  } catch (err) {
    if (err.code !== "HTTP_404") throw err; // nothing was ever saved as a version
  }
  const state = await request(ctx, `${path}/status`);
  const changed = (state.workspaceChange ?? []).filter((x) => x.changeStatus !== "none");
  const conflicts = state.mergeConflict ?? [];
  const content = [...[changed, conflicts].map((list) => list.map(canonicalText).sort()), version.containerVersionId, version.fingerprint];
  return { version, changed, conflicts, content };
}

// The draft's changes, with the newest saved version before and after them: Google gives neither the draft's own base
// nor the old values.
export async function readDraft(ctx, draft) {
  const { version, changed, conflicts, content } = await readState(ctx, draft);
  const after = { ...version };
  const changes = changed.map(entityOf).filter(Boolean);
  for (const x of changes) {
    x.before = version[x.key]?.find((e) => e[x.idKey] === x.id);
    after[x.key] = [...(after[x.key] ?? []).filter((e) => e[x.idKey] !== x.id), ...(x.deleted ? [] : [x.entity])];
  }
  return { from: indexContainer(version), to: indexContainer(after), changes, conflicts, content };
}

export const LATEST_NOTE = "before is the newest saved version: when others saved one since this draft was last synced, their changes show here too";

const conflictRow = (m, c) => {
  const [draft, latest] = [entityOf(m.entityInWorkspace), entityOf(m.entityInBaseVersion)];
  const { item, id, entity } = draft ?? latest ?? { item: "unknown", id: "", entity: {} };
  return { item, id, name: entity.name ?? "", in_draft: !draft || draft.deleted ? "deleted" : "changed", in_version: latest ? "changed" : "deleted", ...(c && { fields: fieldChanges(c, c, latest?.entity, draft?.deleted ? undefined : draft?.entity) }) };
};
const RESOLVE = "Conflicts are resolved in Tag Manager: open `link`";

// The whole draft for reading: what it changes, what to look at in it, its conflicts.
export async function describeDraft(ctx, draft, { full }) {
  const { from, to, changes, conflicts, content } = await readDraft(ctx, draft);
  const helper = await hasHelper(ctx, draft);
  const rows = changes.map(({ key, item, id, entity, before, deleted }) => {
    const after = deleted ? undefined : entity;
    return { change: deleted ? "deleted" : before ? "changed" : "added", item, id, name: entity.name ?? "", flagged: risks(to, key, before, after), fields: fieldChanges(from, to, before ?? (deleted ? entity : undefined), after) };
  });
  const count = (change) => rows.filter((r) => r.change === change).length;
  return {
    content,
    helper,
    view: {
      compared_with: { version: from.version.containerVersionId ?? "none saved yet", name: from.version.name ?? "" },
      note: LATEST_NOTE,
      ...(helper ? { test_helper: HELPER_WARNING } : {}),
      ...(full ? { warning: FULL_WARNING } : {}),
      conflicts: conflicts.length ? conflicts.map((m) => conflictRow(m, to)) : "0 conflicts",
      added: count("added"), deleted: count("deleted"), changed: count("changed"),
      count: rows.length,
      changes: rows.length ? rows : "0 changes in this draft",
    },
    help: [...(conflicts.length ? [`${RESOLVE}; in their fields, before is the version and after the draft`] : []), ...(full ? [] : ["Add --full for whole values and code"])],
  };
}

export async function status(ctx, args) {
  const { flags, positional } = parseArgs(args, { workspace: "string", full: "boolean", json: "boolean" }, "status");
  const container = takeContainer(ctx, positional);
  noMore(positional, "status");
  needWorkspace(flags, "status");
  const draft = await openWorkspace(ctx, container, flags.workspace);
  const { view, help } = await describeDraft(ctx, draft, flags);
  return { rows: "changes", full: flags.full, view: { ...draft.head, ...view, help: ["Nothing here is live until a person publishes it in Tag Manager: open `link`", ...help] } };
}

// ---- workspace create, rename, sync, delete ------------------------------------------------------------------------

const saved = (w, path) => {
  if (!w.workspaceId) throw new AxiError("Tag Manager did not confirm the workspace", "OUTCOME_UNKNOWN", [`Check with \`${BIN} workspaces ${path}\``]);
  return { workspace: w.name, workspace_id: w.workspaceId, link: link(w) };
};

const actions = {
  async create(ctx, container, flags) {
    const parent = await containerPath(ctx, container);
    if ((await listWorkspaces(ctx, parent)).some((w) => w.name === flags.name)) throw new AxiError(`there is a workspace \`${flags.name}\` already`, "ALREADY_EXISTS");
    const body = { name: flags.name };
    const nowhere = indexContainer({});
    const fingerprint = fingerprintOf("workspace create", parent, undefined, body);
    checkFingerprint(flags, flags.name, fingerprint);
    if (flags["dry-run"]) return { container, result: DRY_RUN, fingerprint, fields: fieldChanges(nowhere, nowhere, undefined, body), help: dryRunHelp(ctx, fingerprint) };
    const made = await request(ctx, `${parent}/workspaces`, {}, { method: "POST", body });
    const now = saved(made, parent);
    checkStored(`workspace ${now.workspace_id}`, body, made, { added: true, help: [now.link] });
    return { container, result: "workspace created", ...now };
  },
  async rename(ctx, container, flags) {
    const { workspace, path, parent, head } = await openWorkspace(ctx, container, flags.workspace);
    const after = { ...workspace, name: flags.name };
    const fingerprint = fingerprintOf("workspace rename", path, workspace, { name: flags.name });
    checkFingerprint(flags, workspace.name, fingerprint);
    const nowhere = indexContainer({});
    if (flags["dry-run"]) return { ...head, result: DRY_RUN, fingerprint, fields: fieldChanges(nowhere, nowhere, workspace, after), help: dryRunHelp(ctx, fingerprint) };
    const made = await request(ctx, path, { fingerprint: workspace.fingerprint }, { method: "PUT", body: after });
    const now = saved(made, parent);
    checkStored("workspace", after, made, { help: [now.link] });
    return { container, result: "workspace renamed", ...now };
  },
  async sync(ctx, container, flags) {
    const draft = await openWorkspace(ctx, container, flags.workspace);
    const { workspace, path, head } = draft;
    const { version, content } = await readState(ctx, draft); // Google takes no fingerprint here: compared as late as possible
    const fingerprint = fingerprintOf("workspace sync", path, workspace, content);
    checkFingerprint(flags, workspace.name, fingerprint);
    if (flags["dry-run"]) return { ...head, result: DRY_RUN, fingerprint, would: `bring the newest saved version, ${version.containerVersionId ? `version ${version.containerVersionId}` : "none so far"}, into this draft; Google tells only afterwards what conflicts`, help: dryRunHelp(ctx, fingerprint) };
    const { syncStatus = {}, mergeConflict = [] } = await request(ctx, `${path}:sync`, {}, { method: "POST" });
    const check = `Run \`${BIN} status ${container} --workspace ${workspace.workspaceId}\``;
    if (syncStatus.syncError) throw new AxiError("Tag Manager reports an error while syncing: the draft may not be up to date", "SYNC_FAILED", [check, `Or sync it in Tag Manager: ${link(workspace)}`]);
    const conflicting = syncStatus.mergeConflict || mergeConflict.length > 0;
    return { ...head, result: conflicting ? "synced, with conflicts to resolve" : "synced, no conflicts", conflicts: mergeConflict.map((m) => conflictRow(m)), help: [...(conflicting ? [RESOLVE] : []), check] };
  },
  async delete(ctx, container, flags) {
    const { workspace } = await openWorkspace(ctx, container, flags.workspace);
    throw new AxiError(`${BIN} does not delete workspaces: everything in \`${workspace.name}\` would be lost`, "UNSUPPORTED", [`Delete it in Tag Manager: ${link(workspace)}`]);
  },
};

const ACTION_FLAGS = { create: { name: "string" }, rename: { workspace: "string", name: "string" }, sync: { workspace: "string" }, delete: { workspace: "string" } };

export async function workspace(ctx, [action, ...rest]) {
  if (!Object.hasOwn(actions, action ?? "")) throw usage("workspace needs one of create, rename, sync", [`Run \`${BIN} workspaces\` to list them, \`${BIN} workspace --help\` for flags`]);
  const where = `workspace ${action}`;
  const { flags, positional } = parseArgs(rest, { ...WRITE_FLAGS, ...ACTION_FLAGS[action] }, where);
  const container = takeContainer(ctx, positional);
  noMore(positional, where);
  if (action !== "create") needWorkspace(flags, where);
  if (["create", "rename"].includes(action) && !flags.name) throw usage(`\`${where}\` needs --name <name>`);
  checkInput(flags.name);
  if (action !== "delete") checkConfirmed(ctx, flags, where);
  return { view: await actions[action](ctx, container, flags) };
}
