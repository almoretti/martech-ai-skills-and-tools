// gtm-axi: an AXI for Google Tag Manager (API v2). It reads, and changes drafts
// (workspaces) when told so with --yes; it has no command that saves, publishes or touches the live version.
import { runAxiCli } from "axi-sdk-js";
import { BIN } from "./args.js";
import { auth, googleHeaders } from "./auth.js";
import * as read from "./commands.js";
import { jsonOptions, wantsJson } from "./json.js";
import { present } from "./output.js";
import { createRedactor } from "./redact.js";
import { VERSION } from "./version.js";
import { status, workspace, workspaces } from "./workspace.js";
import { builtins, isVerb, writeItem } from "./write.js";

const CONTAINER_HELP = "GTM-XXXX or accounts/<id>/containers/<id>; may be left out when GTM_CONTAINER is set";
const JSON_HELP = { "--json": "JSON instead of TOON: `rows` (always an array), `count`, `more`" };
const SOURCE_HELP = {
  "--version": "read this version number instead of the live one",
  "--file": "read a Tag Manager export (Admin, Export Container) instead of a container: no sign-in, no request",
  ...JSON_HELP,
};
const FULL_HELP = { "--full": "whole settings, custom HTML, custom JavaScript and template code (untrusted, and may hold secrets this tool does not recognise)" };
const WORKSPACE_HELP = { "--workspace": "the draft: its id or exact name (required)" };
const WRITE_HELP = {
  "--dry-run": "show the item before and after, what to look at, and its fingerprint; changes nothing",
  "--yes": "send it (required for every write)",
  "--fingerprint": "the fingerprint the dry-run printed (required, except to create): refused when the item changed since",
};
const ITEM_HELP = {
  "--param": "key=value: set one parameter; may be repeated",
  "--body": "JSON or @file.json in the API's form: its fields replace the item's, `parameter` entries do so by key, all else stays",
  "--force": "delete or revert although other items refer to it",
};
const writeUsage = (item) => `${BIN} ${item} create|update|delete|revert${item === "tag" ? "|pause|unpause" : ""} <container> [id or exact name] --workspace <name or id> --dry-run | --yes --fingerprint <value>`;
const itemHelp = (item, example) => ({
  description: `Change a ${item} in a draft, never the live version`,
  usage: writeUsage(item),
  container: CONTAINER_HELP,
  flags: { ...WORKSPACE_HELP, ...ITEM_HELP, ...WRITE_HELP, ...FULL_HELP, "--json": "JSON instead of TOON" },
  examples: [`${BIN} ${item} update GTM-XXXX ${example} --dry-run`, `${BIN} ${item} delete GTM-XXXX 31 --workspace "Checkout" --yes --fingerprint 1700000000000`],
});

const HELP = {
  accounts: { description: "Tag Manager accounts this sign-in can read", usage: `${BIN} accounts`, flags: JSON_HELP, examples: [`${BIN} accounts`] },
  containers: { description: "Containers of an account", usage: `${BIN} containers <account>`, flags: JSON_HELP, examples: [`${BIN} containers 6000000001`] },
  overview: { description: "What a container version holds: counts and kinds of tags", container: CONTAINER_HELP, flags: SOURCE_HELP, examples: [`${BIN} overview GTM-XXXX`, `${BIN} overview --file export.json`] },
  tags: { description: "Tags with their triggers and exceptions by name", container: CONTAINER_HELP, flags: SOURCE_HELP, examples: [`${BIN} tags GTM-XXXX`, `${BIN} tags GTM-XXXX --version 12 --json`] },
  tag: {
    description: "One tag of a version: triggers, exceptions, setup and teardown tags, consent, variables, settings. With create, update, delete, revert, pause or unpause: change a tag in a draft",
    usage: `${BIN} tag <container> <id or name> [--flag value]…  |  ${writeUsage("tag")}`,
    container: CONTAINER_HELP,
    flags: { ...FULL_HELP, ...SOURCE_HELP, ...WORKSPACE_HELP, ...ITEM_HELP, ...WRITE_HELP },
    examples: [`${BIN} tag pause GTM-XXXX 14 --workspace "Checkout" --dry-run`, `${BIN} tag GTM-XXXX 14`, `${BIN} tag "GA4 - purchase" --file export.json`],
  },
  triggers: { description: "Triggers with their conditions", container: CONTAINER_HELP, flags: { "--full": "settings longer than a table cell", ...SOURCE_HELP }, examples: [`${BIN} triggers GTM-XXXX`] },
  variables: { description: "Variables with their settings, and the built-in variables switched on", container: CONTAINER_HELP, flags: { ...FULL_HELP, ...SOURCE_HELP }, examples: [`${BIN} variables GTM-XXXX`] },
  versions: { description: "Saved versions, newest first", container: CONTAINER_HELP, flags: { "--limit": "rows (default 50)", "--file": SOURCE_HELP["--file"], ...JSON_HELP }, examples: [`${BIN} versions GTM-XXXX`] },
  diff: {
    description: "What changed between two versions: added, removed and changed entities, matched by id, with the changed fields. Without versions: the live one against the one saved before it, which was possibly never published. Experimental",
    usage: `${BIN} diff <container> [from] [to]  |  ${BIN} diff --file <older.json> --to-file <newer.json>`,
    container: CONTAINER_HELP,
    flags: { "[from] [to]": "version numbers; `to` is the live version when left out", "--file": "an older Tag Manager export, compared with --to-file: no sign-in, no request", "--to-file": "the newer export", ...FULL_HELP, ...JSON_HELP },
    examples: [`${BIN} diff GTM-XXXX`, `${BIN} diff GTM-XXXX 5 7`, `${BIN} diff --file before.json --to-file after.json`],
  },
  audit: { description: "Things to check in a web container: paused, ended or untriggered tags, unused and missing triggers and variables, duplicates, Universal Analytics. Experimental", container: CONTAINER_HELP, flags: SOURCE_HELP, examples: [`${BIN} audit GTM-XXXX`, `${BIN} audit --file export.json`] },
  workspaces: { description: "Workspaces (drafts) of a container", container: CONTAINER_HELP, flags: JSON_HELP, examples: [`${BIN} workspaces GTM-XXXX`] },
  status: { description: "What a draft changes against the newest saved version, what to look at in it, its conflicts, and its Tag Manager link", container: CONTAINER_HELP, flags: { ...WORKSPACE_HELP, ...FULL_HELP, ...JSON_HELP }, examples: [`${BIN} status GTM-XXXX --workspace "Checkout"`] },
  workspace: {
    description: "Create or rename a draft, or sync it with the newest saved version. Deleting one is left to Tag Manager",
    usage: `${BIN} workspace create <container> --name <name>  |  ${BIN} workspace rename|sync <container> --workspace <name or id>`,
    container: CONTAINER_HELP,
    flags: { ...WORKSPACE_HELP, "--name": "create, rename: the name", "--description": "create: a description", ...WRITE_HELP, "--json": "JSON instead of TOON" },
    examples: [`${BIN} workspace create GTM-XXXX --name "Checkout" --dry-run`],
  },
  trigger: itemHelp("trigger", `"CE - purchase" --workspace "Checkout" --body @trigger.json`),
  variable: itemHelp("variable", `"DLV - value" --workspace "Checkout" --param name=ecommerce.value`),
  builtins: {
    description: "Built-in variables enabled in a draft, or enable more",
    usage: `${BIN} builtins <container> --workspace <name or id>  |  ${BIN} builtins enable <container> <type>… --workspace <name or id> --dry-run | --yes`,
    container: CONTAINER_HELP,
    flags: { ...WORKSPACE_HELP, "--dry-run": WRITE_HELP["--dry-run"], "--yes": WRITE_HELP["--yes"], ...JSON_HELP },
    examples: [`${BIN} builtins enable GTM-XXXX clickText clickUrl --workspace "Checkout" --dry-run`],
  },
  auth: {
    description: "Browser OAuth with a Desktop-app client (or GTM_CLIENT_ID/GTM_CLIENT_SECRET). The sign-in is read-only unless --write, which also lets it edit drafts, never publish. No browser here: --manual prints a link to open anywhere, then --code takes the URL you land on; repeat the two client flags with it unless the variables are set",
    usage: `${BIN} auth login [--client-id <id> --client-secret <secret>] [--write] [--manual | --code <url>]  |  ${BIN} auth status`,
    examples: [`${BIN} auth status`, `${BIN} auth login --manual`],
  },
};
const helpFor = (name) => ({ command: name, description: HELP[name].description, usage: `${BIN} ${name} <container> [--flag value]…`, ...HELP[name] });

const TOP_HELP = `usage: ${BIN} <command> <container> [args] [--flag value]…      <container>: GTM-XXXX or accounts/<id>/containers/<id>
       ${BIN}                       home: sign-in and accounts
find:     accounts, containers <account>
read:     overview, tags, tag <id or name>, triggers, variables, versions
check:    diff [from] [to], audit (both experimental)
drafts:   workspaces, status, workspace create|rename|sync, builtins, builtins enable,
          tag|trigger|variable create|update|delete|revert, tag pause|unpause
other:    auth login|status
The live version is read unless --version <number> names another. --file <export.json> reads a Tag Manager export
instead, with no sign-in and no request. --json prints JSON instead of TOON.
Secrets are hidden in all output. Custom HTML and template code are left out unless --full.
Only drafts can be changed, never the live version: nothing here publishes. Look with --dry-run, then send with --yes and
the --fingerprint it printed. Needs \`${BIN} auth login --write\` and an explicit --workspace.
Requests go out 4 seconds apart: Google allows 25 per 100 seconds for a Cloud project.
auth (first match): GTM_SERVICE_ACCOUNT_KEY, GTM_OAUTH_TOKEN, ~/.config/gtm-axi/credentials.json (auth login), Application Default Credentials
env: GTM_CONTAINER (default container), GTM_CLIENT_ID / GTM_CLIENT_SECRET (OAuth client for auth login)
`;

export async function main({ argv = process.argv.slice(2), env = process.env, fetchImpl = globalThis.fetch, getAuthHeaders = googleHeaders, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, stdout } = {}) {
  const ctx = { env, fetchImpl, getAuthHeaders, sleep, now, json: wantsJson(argv), redactor: createRedactor() };
  const { home, ...commandFns } = read;
  const drafts = {
    workspaces, workspace, status, builtins,
    tag: (c, args) => (isVerb(args[0]) ? writeItem(c, "tag", args) : read.tag(c, args)),
    trigger: (c, args) => writeItem(c, "trigger", args),
    variable: (c, args) => writeItem(c, "variable", args),
  };
  const commands = Object.fromEntries(
    Object.entries({ ...commandFns, ...drafts, auth }).map(([name, fn]) => {
      const run = present(ctx, (args) => fn(ctx, args));
      return [name, (args) => (args.includes("--help") ? helpFor(name) : run(args))];
    }),
  );
  // Shadows axi-sdk-js's own update, which installs whatever npm has under this name; this CLI is not published there.
  commands.update = () => ({ update: "from the repository, not npm", steps: ["In your clone of martech-ai-skills-and-tools: `git pull`", `Then in CLI/${BIN}: \`npm install\``] });
  await runAxiCli({
    description: "Google Tag Manager for agents: containers, tags, triggers, variables, versions, export files, diff and audit; edits drafts with --yes, never publishes",
    version: VERSION,
    argv,
    stdout,
    topLevelHelp: TOP_HELP,
    home: present(ctx, () => home(ctx)),
    commands,
    ...(ctx.json && jsonOptions(argv, commands)),
  });
}
