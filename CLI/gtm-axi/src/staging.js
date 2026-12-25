// Testing a draft without publishing it: saving it as a version, environments, and the preview link of one.
import { AxiError } from "axi-sdk-js";
import { BIN, noMore, parseArgs, takeContainer, usage } from "./args.js";
import { fieldChanges } from "./compare.js";
import { checkConfirmed, checkFingerprint, checkInput, checkStored, DRY_RUN, dryRunHelp, fingerprintOf, WRITE_FLAGS } from "./confirm.js";
import { indexContainer } from "./container.js";
import { hasHelper, HELPER, HELPER_WARNING } from "./helper-template.js";
import { request, requestAll } from "./http.js";
import { checkVersion, containerPath } from "./source.js";
import { describeDraft, needWorkspace, openWorkspace, pick, readState } from "./workspace.js";

// ---- version create ------------------------------------------------------------------------------------------------

const versionName = (name, helper) => (helper && !name.includes(HELPER) ? `${name} [with ${HELPER}]` : name);

export async function version(ctx, [action, ...rest]) {
  if (action !== "create") throw usage("version needs create", [`\`${BIN} versions\` lists the saved ones; publishing one is left to a person in Tag Manager`]);
  const where = "version create";
  const { flags, positional } = parseArgs(rest, { ...WRITE_FLAGS, workspace: "string", name: "string", full: "boolean" }, where);
  const container = takeContainer(ctx, positional);
  noMore(positional, where);
  needWorkspace(flags, where);
  if (!flags.name) throw usage(`\`${where}\` needs --name <name>`);
  checkInput(flags.name);
  checkConfirmed(ctx, flags, where, "staging");

  const draft = await openWorkspace(ctx, container, flags.workspace);
  const { workspace_id: id } = draft.head;
  const fingerprintFor = (content, name) => fingerprintOf(where, draft.path, undefined, { content, name });
  if (flags["dry-run"]) {
    const { view, help, content, helper } = await describeDraft(ctx, draft, flags);
    const name = versionName(flags.name, helper);
    const fingerprint = fingerprintFor(content, name);
    return {
      rows: "changes",
      full: flags.full,
      view: {
        ...draft.head,
        result: DRY_RUN,
        would: `save this draft as version \`${name}\`; Live stays as it is, the Latest environment shows the new version at once`,
        deletes_workspace: `Google deletes workspace ${id} when it saves the version, and makes a new one`,
        fingerprint,
        ...view,
        help: [...dryRunHelp(ctx, fingerprint, "staging"), ...help],
      },
    };
  }

  const helper = await hasHelper(ctx, draft);
  const name = versionName(flags.name, helper);
  // Google takes no fingerprint here: compared as late as possible
  checkFingerprint(flags, draft.workspace.name, fingerprintFor((await readState(ctx, draft)).content, name));
  process.stderr.write(`saving workspace ${id} as a version: Google deletes that workspace and makes a new one\n`);
  const made = await request(ctx, `${draft.path}:create_version`, {}, { method: "POST", body: { name } });
  const { containerVersion: saved = {}, newWorkspacePath, compilerError, syncStatus = {} } = made;
  const version = saved.containerVersionId;
  const next = /\/workspaces\/(\d+)$/.exec(newWorkspacePath ?? "")?.[1];
  const { accountId, containerId } = draft.workspace;
  const link = next && `https://tagmanager.google.com/#/container/accounts/${accountId}/containers/${containerId}/workspaces/${next}`;
  const failed = compilerError ? ["Tag Manager reports a compiler error", "COMPILER_ERROR"] : syncStatus.syncError || syncStatus.mergeConflict ? [`Tag Manager reports ${syncStatus.syncError ? "an error" : "a conflict"} while syncing the draft`, "SYNC_FAILED"] : undefined;
  if (failed || !version || !next) {
    const [problem, code] = failed ?? [`Tag Manager did not confirm the ${version ? "new workspace" : "version"}`, "OUTCOME_UNKNOWN"];
    throw new AxiError(`${problem}: ${version ? `version ${version} was named, but do not use it before looking at it` : "no version was named"}`, code, [
      next ? `The new workspace is ${next}: ${link}` : `No new workspace was named: see whether ${id} is still there with \`${BIN} workspaces ${container}\``,
      `Run \`${BIN} versions ${container}\` before repeating it`,
    ]);
  }
  checkStored(`version ${version}`, { name }, saved, { added: true, help: [`The new workspace is ${next}: ${link}`] });
  return {
    view: {
      container,
      result: "version saved; not live until a person publishes it",
      version,
      version_name: saved.name,
      ...(helper ? { test_helper: HELPER_WARNING } : {}),
      deleted_workspace_id: id,
      new_workspace_id: next,
      link,
      help: [`Run \`${BIN} environment point ${container} <environment> --version ${version} --dry-run\` to test it`, `Run \`${BIN} diff ${container} <older version> ${version}\` for what it holds`],
    },
  };
}

// ---- environments --------------------------------------------------------------------------------------------------

const SPREADS = "this is publishing to that environment: every site that carries its snippet gets the version at once, visitors included";
// All that is ever sent. An update is a PUT, so what is there already goes along; codes, ids and workspaceId never do.
const FIELDS = ["type", "name", "description", "url", "enableDebug", "containerVersionId"];
const sendable = (e) => Object.fromEntries(FIELDS.filter((k) => e[k] !== undefined).map((k) => [k, e[k]]));

const listEnvironments = (ctx, path) => requestAll(ctx, `${path}/environments`, "environment");
const link = (e) => e.tagManagerUrl ?? `https://tagmanager.google.com/#/container/accounts/${e.accountId}/containers/${e.containerId}`;
const shows = (e) => e.containerVersionId ?? (e.workspaceId ? `none: workspace ${e.workspaceId}` : "none");
const row = (e) => ({ id: e.environmentId, name: e.name, type: e.type, version: shows(e), url: e.url ?? "", description: e.description ?? "" });

const nowhere = indexContainer({});
const differences = (before, after) => fieldChanges(nowhere, nowhere, before && sendable(before), sendable(after));

export async function openEnvironment(ctx, container, wanted) {
  const parent = await containerPath(ctx, container);
  const environment = pick(await listEnvironments(ctx, parent), "environmentId", "environment", wanted, `in ${container}`);
  return { parent, path: `${parent}/environments/${environment.environmentId}`, environment };
}

const refuse = (what, e) => new AxiError(`${BIN} does not ${what}`, "UNSUPPORTED", [`Do it in Tag Manager (Admin, Environments): ${link(e)}`]);
function checkOwn(e) {
  if (e.type !== "user") throw refuse(`change \`${e.name}\`: it is Tag Manager's own environment (type ${e.type ?? "unknown"})`, e);
}

// Reads it again just before the write, sends the whole of it, and reads back what was stored. `kept` is the version it
// must still show: a PUT without the version would take it away.
async function send(ctx, container, path, flags, changes, fingerprintFor, kept) {
  const now = await request(ctx, path);
  checkOwn(now);
  checkFingerprint(flags, now.name, fingerprintFor(now));
  if (kept && now.containerVersionId !== kept) throw new AxiError(`\`${now.name}\` showed version ${kept}, and now ${shows(now)}: nothing was sent`, "CHANGED_SINCE", ["Run it with --dry-run again and look at its version"]);
  const body = sendable({ ...now, ...changes });
  await request(ctx, path, { fingerprint: now.fingerprint }, { method: "PUT", body });
  const check = `Run \`${BIN} environment show ${container} ${now.environmentId}\``;
  let stored;
  try {
    stored = await request(ctx, path);
  } catch (err) {
    throw new AxiError(`Tag Manager took the change, but reading it back failed: ${err.message}`, "OUTCOME_UNKNOWN", [check]);
  }
  const wrong = FIELDS.filter((k) => (stored[k] ?? "").toString() !== (body[k] ?? "").toString() && !(k === "enableDebug" && !stored[k] && !body[k]));
  if (wrong.length) throw new AxiError(`the environment does not hold what was sent: ${wrong.join(", ")}`, "NOT_SAVED", [`${check} for what it holds now`]);
  return stored;
}

export function checkUrl(text, flag) {
  let url;
  try {
    url = new URL(text);
  } catch {}
  if (!["http:", "https:"].includes(url?.protocol)) throw usage(`${flag} takes a whole address that starts with http:// or https://`);
  return url.href;
}

const SETTINGS = { name: "string", description: "string", url: "string" };
const given = (flags) => Object.fromEntries(Object.keys(SETTINGS).filter((k) => flags[k] !== undefined).map((k) => [k, flags[k]]));

const ACTIONS = {
  show: {
    flags: { json: "boolean" },
    async run(ctx, container, flags, wanted) {
      const { environment: e } = await openEnvironment(ctx, container, wanted);
      return { container, ...row(e), debug_by_default: !!e.enableDebug, link: link(e), help: [`Run \`${BIN} preview-link ${container} ${e.environmentId} --url <page>\` to test a page with it`] };
    },
  },
  create: {
    flags: { ...WRITE_FLAGS, ...SETTINGS },
    async run(ctx, container, flags) {
      const parent = await containerPath(ctx, container);
      if ((await listEnvironments(ctx, parent)).some((e) => e.name === flags.name)) throw new AxiError(`there is an environment \`${flags.name}\` already`, "ALREADY_EXISTS");
      const body = sendable({ type: "user", ...given(flags) });
      const fingerprint = fingerprintOf("environment create", parent, undefined, body);
      checkFingerprint(flags, flags.name, fingerprint);
      if (flags["dry-run"]) return { container, result: DRY_RUN, fingerprint, fields: differences(undefined, body), help: dryRunHelp(ctx, fingerprint) };
      const made = await request(ctx, `${parent}/environments`, {}, { method: "POST", body });
      if (!made.environmentId) throw new AxiError("Tag Manager did not confirm the environment", "OUTCOME_UNKNOWN", [`Check with \`${BIN} environments ${container}\``]);
      checkStored(`environment ${made.environmentId}`, body, made, { added: true, help: [`Look at it in Tag Manager: ${link(made)}`] });
      return { container, result: "environment created", ...row(made), link: link(made), help: [`Run \`${BIN} environment point ${container} ${made.environmentId} --version <version> --dry-run\` to give it a version`] };
    },
  },
  update: {
    flags: { ...WRITE_FLAGS, ...SETTINGS },
    async run(ctx, container, flags, wanted) {
      const { path, environment: e } = await openEnvironment(ctx, container, wanted);
      checkOwn(e);
      // workspaceId is never sent, so writing this one would cut its link to the draft
      if (e.workspaceId && !e.containerVersionId) throw refuse(`change the settings of \`${e.name}\`: it shows a draft, and would lose it`, e);
      const fingerprintFor = (now) => fingerprintOf("environment update", path, now, given(flags));
      const after = { ...e, ...given(flags) };
      const fields = differences(e, after);
      const view = { container, id: e.environmentId, name: after.name };
      if (!fields.paths.length) return { ...view, result: "it is so already: nothing to change, nothing was sent" };
      checkFingerprint(flags, e.name, fingerprintFor(e));
      if (flags["dry-run"]) return { ...view, result: DRY_RUN, version: shows(e), fingerprint: fingerprintFor(e), fields, help: dryRunHelp(ctx, fingerprintFor(e)) };
      const stored = await send(ctx, container, path, flags, given(flags), fingerprintFor, e.containerVersionId);
      return { ...view, result: "environment updated", version: shows(stored), fields: differences(e, stored), link: link(stored) };
    },
  },
  point: {
    flags: { ...WRITE_FLAGS, version: "string", confirm: "string" },
    async run(ctx, container, flags, wanted) {
      const { parent, path, environment: e } = await openEnvironment(ctx, container, wanted);
      checkOwn(e);
      if (!flags["dry-run"] && flags.confirm !== e.name) throw usage(`--confirm must be the environment's exact name, \`${e.name}\`: nothing was sent`);
      const change = { containerVersionId: flags.version };
      const fingerprintFor = (now) => fingerprintOf("environment point", path, now, change);
      const versions = await requestAll(ctx, `${parent}/version_headers`, "containerVersionHeader");
      const named = (id) => {
        const { name } = versions.find((v) => v.containerVersionId === id) ?? {};
        return name ? `${id} (${name})` : id;
      };
      if (!versions.some((v) => v.containerVersionId === flags.version && !v.deleted)) throw new AxiError(`no version ${flags.version} of ${container}`, "NOT_FOUND", [`Run \`${BIN} versions ${container}\` to list its versions`]);
      const sides = { old_version: named(shows(e)), new_version: named(flags.version) };
      const view = { container, id: e.environmentId, name: e.name, ...sides };
      if (e.containerVersionId === flags.version) return { ...view, result: "it shows that version already: nothing was sent" };
      checkFingerprint(flags, e.name, fingerprintFor(e));
      const compare = e.containerVersionId ? [`Run \`${BIN} diff ${container} ${e.containerVersionId} ${flags.version}\` for what changes there`] : [];
      if (flags["dry-run"]) return { ...view, result: DRY_RUN, warning: SPREADS, fingerprint: fingerprintFor(e), help: [...compare, ...dryRunHelp(ctx, fingerprintFor(e)), "and with --confirm and the environment's exact name (`name` above)"] };
      const stored = await send(ctx, container, path, flags, change, fingerprintFor);
      return { ...view, result: "the environment shows the new version (read back)", version: shows(stored), warning: SPREADS, link: link(stored), help: [`Run \`${BIN} preview-link ${container} ${e.environmentId} --url <page>\` to test a page with it`] };
    },
  },
  delete: {
    flags: WRITE_FLAGS,
    async run(ctx, container, flags, wanted) {
      const { environment: e } = await openEnvironment(ctx, container, wanted);
      throw refuse(`delete environments: sites that carry the snippet of \`${e.name}\` would lose their tags`, e);
    },
  },
};

export async function environments(ctx, args) {
  const { positional } = parseArgs(args, { json: "boolean" }, "environments");
  const container = takeContainer(ctx, positional);
  noMore(positional, "environments");
  const rows = (await listEnvironments(ctx, await containerPath(ctx, container))).map(row);
  return { rows: "environments", view: { container, count: rows.length, environments: rows.length ? rows : "0 environments", help: ["Only those of type user can be changed here; Live and Latest are Tag Manager's own", `Run \`${BIN} environment show ${container} <name or id>\` for one`] } };
}

export async function environment(ctx, [action, ...rest]) {
  if (!Object.hasOwn(ACTIONS, action ?? "")) throw usage("environment needs one of show, create, update, point", [`Run \`${BIN} environments\` to list them, \`${BIN} environment --help\` for flags`]);
  const where = `environment ${action}`;
  const { flags, positional } = parseArgs(rest, ACTIONS[action].flags, where);
  const container = takeContainer(ctx, positional);
  const wanted = action === "create" ? undefined : positional.shift();
  if (action !== "create" && !wanted) throw usage(`\`${where}\` needs the id or exact name of an environment`, [`Run \`${BIN} environments ${container}\` to list them`]);
  noMore(positional, where);
  if (action === "create" && !flags.name) throw usage(`\`${where}\` needs --name <name>`);
  if (action === "update" && !Object.keys(given(flags)).length) throw usage(`\`${where}\` needs --name, --description or --url`);
  if (flags.url !== undefined) checkUrl(flags.url, "--url");
  checkInput(given(flags));
  if (action === "point") {
    if (!flags.version) throw usage(`\`${where}\` needs --version <number>`, [`Run \`${BIN} versions ${container}\` to list them`]);
    checkVersion(flags.version);
  }
  if (["create", "update", "point"].includes(action)) checkConfirmed(ctx, flags, where);
  if (action === "point" && !flags["dry-run"] && !flags.confirm) throw usage(`\`${where}\` needs --confirm <the environment's name>`, [SPREADS]);
  return { view: await ACTIONS[action].run(ctx, container, flags, wanted) };
}

// ---- preview link --------------------------------------------------------------------------------------------------

export async function previewLink(ctx, args) {
  const where = "preview-link";
  const { flags, positional } = parseArgs(args, { url: "string", json: "boolean" }, where);
  const container = takeContainer(ctx, positional);
  const wanted = positional.shift();
  if (!wanted) throw usage(`${where} needs the id or exact name of an environment`, [`Run \`${BIN} environments ${container}\` to list them`]);
  noMore(positional, where);
  if (!flags.url) throw usage(`${where} needs --url <page>`);
  const page = checkUrl(flags.url, "--url");
  if (ctx.redactor.text(page) !== page) throw usage("--url holds what looks like a password or key: leave it out, and add it in the browser");
  const { parent, environment: e } = await openEnvironment(ctx, container, wanted);
  if (!e.authorizationCode) throw new AxiError(`Google gave no preview code for \`${e.name}\``, "UNSUPPORTED", [`Start the preview in Tag Manager (Admin, Environments): ${link(e)}`]);
  const publicId = container.startsWith("GTM-") ? container : (await request(ctx, parent)).publicId;
  if (!publicId) throw new AxiError(`Google named no GTM id for ${container}`, "BAD_RESPONSE", ["Pass GTM-XXXX as the container"]);
  return {
    preview: { container: publicId, environmentId: e.environmentId, page, code: e.authorizationCode },
    view: {
      container: publicId,
      environment: e.name,
      version: shows(e),
      status: "best effort: Google does not document this link; it opens Tag Assistant",
      warning: "the link is a secret: whoever has it can see this environment, so do not post it or put it in a file. Testing sends real data: the tags fire, and hits, conversions and orders are counted",
    },
  };
}
