// gtm-axi: an AXI for Google Tag Manager (API v2). It reads, and changes drafts
// (workspaces), versions and environments when told so with --yes; it has no command that publishes to or touches Live.
import { runAxiCli } from "axi-sdk-js";
import { BIN } from "./args.js";
import { auth, googleHeaders } from "./auth.js";
import * as read from "./commands.js";
import { testHelper } from "./helper.js";
import { jsonOptions, wantsJson } from "./json.js";
import { present } from "./output.js";
import { test } from "./pagetest.js";
import { createRedactor } from "./redact.js";
import { environment, environments, previewLink, version } from "./staging.js";
import { VERSION } from "./version.js";
import { fetchWeb } from "./web.js";
import { status, workspace, workspaces } from "./workspace.js";
import { builtins, isVerb, writeItem } from "./write.js";

const CONTAINER_HELP = "GTM-XXXX or accounts/<id>/containers/<id>; may be left out when GTM_CONTAINER is set";
const JSON_HELP = { "--json": "JSON instead of TOON: a list is `rows` (always an array), `count`, `more`; anything else has fields of its own" };
const SOURCE_HELP = {
  "--version": "read this version number instead of the live one",
  "--file": "read a Tag Manager export (Admin, Export Container) instead of a container: no sign-in, no request",
  ...JSON_HELP,
};
const FULL_HELP = { "--full": "whole settings, custom HTML, custom JavaScript and template code (untrusted, and may hold secrets this tool does not recognise)" };
const WORKSPACE_HELP = { "--workspace": "the draft: its id or exact name (required)" };
const WRITE_HELP = {
  "--dry-run": "show the item before and after, what to look at, and a fingerprint of the item and the change; changes nothing",
  "--yes": "send it (required for every write)",
  "--fingerprint": "the fingerprint the dry-run of the same command printed (required): refused when the item changed since, or the command asks for anything else",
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
    flags: { ...WORKSPACE_HELP, "--name": "create, rename: the name", ...WRITE_HELP, "--json": "JSON instead of TOON" },
    examples: [`${BIN} workspace create GTM-XXXX --name "Checkout" --dry-run`],
  },
  version: {
    description: "Save a draft as a version, to test it with an environment. Nothing goes live, but the Latest environment shows it at once. Google deletes the workspace and makes a new one. Publishing is left to a person in Tag Manager",
    usage: `${BIN} version create <container> --workspace <name or id> --name <name> --dry-run | --yes --fingerprint <value>`,
    container: CONTAINER_HELP,
    flags: { ...WORKSPACE_HELP, "--name": "the version's name (required)", "--dry-run": "show the whole draft, what to look at in it and its conflicts, and the draft's fingerprint; changes nothing", "--yes": "send it (required); needs `auth login --staging`", "--fingerprint": "the fingerprint the dry-run printed (required): refused when anything in the draft, its conflicts, the newest saved version or --name changed since", ...FULL_HELP, ...JSON_HELP },
    examples: [`${BIN} version create GTM-XXXX --workspace "Checkout" --name "Checkout events" --dry-run`],
  },
  environments: { description: "Environments of a container with the version each shows", container: CONTAINER_HELP, flags: JSON_HELP, examples: [`${BIN} environments GTM-XXXX`] },
  environment: {
    description: "Show, create or update an environment, or point one at a saved version. Pointing is publishing to that environment: every site that carries its snippet gets the version at once, visitors included. Only environments of type user: Live and Latest, and deleting one, are left to Tag Manager",
    usage: `${BIN} environment show <container> <name or id>  |  ${BIN} environment create <container> --name <name> [--description <text>] [--url <page>] --dry-run | --yes --fingerprint <value>  |  ${BIN} environment update <container> <name or id> [--name …] [--description …] [--url …] --dry-run | --yes --fingerprint <value>  |  ${BIN} environment point <container> <name or id> --version <number> --dry-run | --yes --fingerprint <value> --confirm <name>`,
    container: CONTAINER_HELP,
    flags: { "--name": "create, update: the name", "--description": "create, update: a description", "--url": "create, update: the page a preview opens by default", "--version": "point: the saved version to show", "--confirm": "point: the environment's exact name (required with --yes)", ...WRITE_HELP, "--json": "JSON instead of TOON" },
    examples: [`${BIN} environment point GTM-XXXX "Staging" --version 12 --dry-run`],
  },
  "preview-link": {
    description: "A Tag Assistant link that opens a page with the version an environment shows. The link is a secret, and testing with it sends real data. Best effort: Google does not document its form",
    usage: `${BIN} preview-link <container> <environment name or id> --url <page>`,
    container: CONTAINER_HELP,
    flags: { "--url": "the page to test, http or https (required)", "--json": "JSON instead of TOON" },
    examples: [`${BIN} preview-link GTM-XXXX "Staging" --url https://staging.example.com/`],
  },
  "test-helper": {
    description: "Put the helper `gtm-axi test` needs into a draft, or take it out: a custom template, a trigger on every event and one tag. The tag tells the test's browser which tags fired; for visitors it does nothing. Experimental",
    usage: `${BIN} test-helper add <container> --workspace <name or id> --dry-run | --yes --fingerprint <value>  |  ${BIN} test-helper remove <container> --workspace <name or id> --dry-run | --yes --fingerprint <value>`,
    container: CONTAINER_HELP,
    flags: { ...WORKSPACE_HELP, "--dry-run": "show what would be made or deleted; changes nothing", "--yes": "send it (required)", "--fingerprint": "the fingerprint the dry-run printed (required); it stays good for the parts that are left when something broke off", "--full": "add: the template's code in the dry-run", "--json": "JSON instead of TOON" },
    examples: [`${BIN} test-helper add GTM-XXXX --workspace "Checkout" --dry-run`],
  },
  test: {
    description: "Open a page in a hidden browser with the version an environment shows, and list which tags fired on which event, the data layer, the consent state and the requests vendors would have got. Only the page, scripts, styles, fonts and the page's own pictures load; all else, the page's own fetches and frames too, is answered by a stub, and no option changes that. So the page may be incomplete, and not seen is not proof. A hit disguised as a script, style or font can still get out. Nothing is clicked, filled in or bought. Exits 1 with `not tested` when the page did not load exactly one copy of the container or the helper did not report. Needs the test helper in that version, and Playwright. Experimental",
    usage: `${BIN} test <container> <url> --environment <name or id>`,
    container: CONTAINER_HELP,
    flags: { "--environment": "the environment whose version is tested (required)", ...JSON_HELP },
    examples: [`${BIN} test GTM-XXXX https://staging.example.com/ --environment "Staging"`],
  },
  trigger: itemHelp("trigger", `"CE - purchase" --workspace "Checkout" --body @trigger.json`),
  variable: itemHelp("variable", `"DLV - value" --workspace "Checkout" --param name=ecommerce.value`),
  builtins: {
    description: "Built-in variables enabled in a draft, or enable more",
    usage: `${BIN} builtins <container> --workspace <name or id>  |  ${BIN} builtins enable <container> <type>… --workspace <name or id> --dry-run | --yes --fingerprint <value>`,
    container: CONTAINER_HELP,
    flags: { ...WORKSPACE_HELP, "--dry-run": WRITE_HELP["--dry-run"], "--yes": WRITE_HELP["--yes"], "--fingerprint": WRITE_HELP["--fingerprint"], ...JSON_HELP },
    examples: [`${BIN} builtins enable GTM-XXXX clickText clickUrl --workspace "Checkout" --dry-run`],
  },
  auth: {
    description: "Browser OAuth with a Desktop-app client (or GTM_CLIENT_ID/GTM_CLIENT_SECRET). The sign-in is read-only unless --write, which also lets it edit drafts and environments, or --staging, which lets it save versions as well. Neither can publish to Live. No browser here: --manual prints a link to open anywhere, then --code takes the whole URL you land on, once, on the same machine and within 15 minutes; repeat the two client flags with it unless the variables are set",
    usage: `${BIN} auth login [--client-id <id> --client-secret <secret>] [--write | --staging] [--manual | --code <url>]  |  ${BIN} auth status`,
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
staging:  version create, environments, environment show|create|update|point, preview-link <environment> --url <page>
testing:  test-helper add|remove, test <url> --environment <name> (experimental; needs Playwright)
other:    auth login|status
The live version is read unless --version <number> names another. --file <export.json> reads a Tag Manager export
instead, with no sign-in and no request. --json prints JSON instead of TOON.
Secrets are hidden in all output, except the code in the link \`preview-link\` prints. Custom HTML and template code are left out unless --full.
Drafts, versions and environments can be changed, never Live. Look with --dry-run, then send with --yes and the
--fingerprint it printed, which holds for that very change only. Needs \`${BIN} auth login --write\`, or --staging to save versions.
\`environment point\` is publishing to that environment: every site that carries its snippet gets the version at once.
Requests go out 4 seconds apart: Google allows 25 per 100 seconds for a Cloud project.
auth (first match): GTM_SERVICE_ACCOUNT_KEY, GTM_OAUTH_TOKEN, ~/.config/gtm-axi/credentials.json (auth login), Application Default Credentials
env: GTM_CONTAINER (default container), PLAYWRIGHT_DIR (folder whose node_modules has Playwright, for \`test\`), GTM_AXI_NO_SANDBOX=1 (\`test\` without the browser's sandbox, for containers and CI), GTM_CLIENT_ID / GTM_CLIENT_SECRET (OAuth client for auth login)
`;

export async function main({ argv = process.argv.slice(2), env = process.env, fetchImpl = globalThis.fetch, getAuthHeaders = googleHeaders, fetchWeb: web = fetchWeb, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, stdout } = {}) {
  const ctx = { env, fetchImpl, getAuthHeaders, fetchWeb: web, sleep, now, json: wantsJson(argv), redactor: createRedactor() };
  // the SDK quotes the first word when it is a flag or no command, before any handler could hide a secret in it
  const words = argv.map((word, i) => (i ? word : ctx.redactor.text(word)));
  const { home, ...commandFns } = read;
  const drafts = {
    workspaces, workspace, status, builtins, version, environments, environment, "preview-link": previewLink, "test-helper": testHelper, test,
    tag: (c, args) => (isVerb(args[0]) ? writeItem(c, "tag", args) : read.tag(c, args)),
    trigger: (c, args) => writeItem(c, "trigger", args),
    variable: (c, args) => writeItem(c, "variable", args),
  };
  const commands = Object.fromEntries(
    Object.entries({ ...commandFns, ...drafts, auth }).map(([name, fn]) => {
      const run = present(ctx, (args) => fn(ctx, args), { mayShowPreview: name === "preview-link" });
      return [name, (args) => (args.includes("--help") ? helpFor(name) : run(args))];
    }),
  );
  // Shadows axi-sdk-js's own update, which installs whatever npm has under this name; this CLI is not published there.
  commands.update = () => ({ update: "from the repository, not npm", steps: ["In your clone of martech-ai-skills-and-tools: `git pull`", `Then in CLI/${BIN}: \`npm install\``] });
  await runAxiCli({
    description: "Google Tag Manager for agents: containers, tags, triggers, variables, versions, export files, diff and audit; edits drafts, saves versions and points environments with --yes, never publishes to Live; tests which tags fire on a page (experimental)",
    version: VERSION,
    argv: words,
    stdout,
    topLevelHelp: TOP_HELP,
    home: present(ctx, () => home(ctx)),
    commands,
    ...(ctx.json && jsonOptions(words, commands)),
  });
}
