// gtm-axi: an AXI for Google Tag Manager (API v2). Read-only: it sends GET requests and asks for the read-only scope.
import { runAxiCli } from "axi-sdk-js";
import { BIN } from "./args.js";
import { auth, googleHeaders } from "./auth.js";
import * as read from "./commands.js";
import { jsonOptions, wantsJson } from "./json.js";
import { present } from "./output.js";
import { createRedactor } from "./redact.js";
import { VERSION } from "./version.js";

const CONTAINER_HELP = "GTM-XXXX or accounts/<id>/containers/<id>; may be left out when GTM_CONTAINER is set";
const JSON_HELP = { "--json": "JSON instead of TOON: `rows` (always an array), `count`, `more`" };
const SOURCE_HELP = {
  "--version": "read this version number instead of the live one",
  "--file": "read a Tag Manager export (Admin, Export Container) instead of a container: no sign-in, no request",
  ...JSON_HELP,
};
const FULL_HELP = { "--full": "whole settings, custom HTML, custom JavaScript and template code (untrusted, and may hold secrets this tool does not recognise)" };

const HELP = {
  accounts: { description: "Tag Manager accounts this sign-in can read", usage: `${BIN} accounts`, flags: JSON_HELP, examples: [`${BIN} accounts`] },
  containers: { description: "Containers of an account", usage: `${BIN} containers <account>`, flags: JSON_HELP, examples: [`${BIN} containers 6000000001`] },
  overview: { description: "What a container version holds: counts and kinds of tags", container: CONTAINER_HELP, flags: SOURCE_HELP, examples: [`${BIN} overview GTM-XXXX`, `${BIN} overview --file export.json`] },
  tags: { description: "Tags with their triggers and exceptions by name", container: CONTAINER_HELP, flags: SOURCE_HELP, examples: [`${BIN} tags GTM-XXXX`, `${BIN} tags GTM-XXXX --version 12 --json`] },
  tag: {
    description: "One tag: triggers, exceptions, setup and teardown tags, consent, variables, settings",
    usage: `${BIN} tag <container> <id or name> [--flag value]…`,
    container: CONTAINER_HELP,
    flags: { ...FULL_HELP, ...SOURCE_HELP },
    examples: [`${BIN} tag GTM-XXXX 14`, `${BIN} tag "GA4 - purchase" --file export.json`],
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
  auth: {
    description: "Browser OAuth with a Desktop-app client (or GTM_CLIENT_ID/GTM_CLIENT_SECRET), read-only scope. No browser here: --manual prints a link to open anywhere, then --code takes the URL you land on; repeat the two client flags with it unless the variables are set",
    usage: `${BIN} auth login [--client-id <id> --client-secret <secret>] [--manual | --code <url>]  |  ${BIN} auth status`,
    examples: [`${BIN} auth status`, `${BIN} auth login --manual`],
  },
};
const helpFor = (name) => ({ command: name, description: HELP[name].description, usage: `${BIN} ${name} <container> [--flag value]…`, ...HELP[name] });

const TOP_HELP = `usage: ${BIN} <command> <container> [args] [--flag value]…      <container>: GTM-XXXX or accounts/<id>/containers/<id>
       ${BIN}                       home: sign-in and accounts
find:     accounts, containers <account>
read:     overview, tags, tag <id or name>, triggers, variables, versions
check:    diff [from] [to], audit (both experimental)
other:    auth login|status
The live version is read unless --version <number> names another. --file <export.json> reads a Tag Manager export
instead, with no sign-in and no request. --json prints JSON instead of TOON.
Secrets are hidden in all output. Custom HTML and template code are left out unless --full.
Read-only: no command changes anything in Tag Manager.
Requests go out 4 seconds apart: Google allows 25 per 100 seconds for a Cloud project.
auth (first match): GTM_SERVICE_ACCOUNT_KEY, GTM_OAUTH_TOKEN, ~/.config/gtm-axi/credentials.json (auth login), Application Default Credentials
env: GTM_CONTAINER (default container), GTM_CLIENT_ID / GTM_CLIENT_SECRET (OAuth client for auth login)
`;

export async function main({ argv = process.argv.slice(2), env = process.env, fetchImpl = globalThis.fetch, getAuthHeaders = googleHeaders, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, stdout } = {}) {
  const ctx = { env, fetchImpl, getAuthHeaders, sleep, now, json: wantsJson(argv), redactor: createRedactor() };
  const { home, ...commandFns } = read;
  const commands = Object.fromEntries(
    Object.entries({ ...commandFns, auth }).map(([name, fn]) => {
      const run = present(ctx, (args) => fn(ctx, args));
      return [name, (args) => (args.includes("--help") ? helpFor(name) : run(args))];
    }),
  );
  // Shadows axi-sdk-js's own update, which installs whatever npm has under this name; this CLI is not published there.
  commands.update = () => ({ update: "from the repository, not npm", steps: ["In your clone of martech-ai-skills-and-tools: `git pull`", `Then in CLI/${BIN}: \`npm install\``] });
  await runAxiCli({
    description: "Google Tag Manager for agents: containers, tags, triggers, variables, versions, export files, diff and audit; read-only",
    version: VERSION,
    argv,
    stdout,
    topLevelHelp: TOP_HELP,
    home: present(ctx, () => home(ctx)),
    commands,
    ...(ctx.json && jsonOptions(argv, commands)),
  });
}
