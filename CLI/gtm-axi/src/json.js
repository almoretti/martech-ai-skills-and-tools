// --json: the TOON view's data as one JSON document. axi-sdk-js has no JSON option, but it prints a handler's string
// as is and lets a CLI format its own errors. The same file is in google-ads-axi, gsec-axi and gtm-axi: keep them identical.
import { AxiError, exitCodeForError } from "axi-sdk-js";

const print = (doc) => JSON.stringify(doc, null, 2);
const printError = (error, code, help = []) => `${print({ error, code, ...(help.length ? { help } : {}) })}\n`;

export const wantsJson = (argv) => argv.some((a) => /^--json(=|$)/.test(a) && a !== "--json=false");

// `key` holds the view's rows, its single object, or its "0 rows…" sentence; in JSON `rows` is always an array.
export function rowsDoc(view, key, { more, total }) {
  const { [key]: list, count, ...rest } = view;
  const rows = typeof list === "string" ? [] : [list].flat();
  return { ...rest, ...(typeof list === "string" ? { message: list } : {}), count: rows.length, more, total, rows };
}

// runAxiCli options that make every command's output and every error JSON.
export function jsonOptions(argv, commands) {
  return {
    commands: Object.fromEntries(Object.entries(commands).map(([name, run]) => [name, async (args) => print(await run(args))])),
    initialize: () => {
      // The SDK would print this error as TOON without calling formatError.
      if (argv[0].startsWith("-")) throw new AxiError("Flags must come after the command", "VALIDATION_ERROR", [`Move \`${argv[0]}\` after the command`]);
    },
    formatError: (err) => ({ output: printError(err?.message ?? String(err), err instanceof AxiError ? err.code : "UNKNOWN", err?.suggestions), exitCode: exitCodeForError(err) }),
    renderUnknownCommand: (name) => printError(`Unknown command: ${name}`, "VALIDATION_ERROR", ["Run `--help` to see available commands"]),
  };
}
