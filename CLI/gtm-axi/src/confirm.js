// What every write asks for before it is sent: --yes, the fingerprint a dry-run printed, a sign-in that may edit.
import { createHash } from "node:crypto";
import { AxiError } from "axi-sdk-js";
import { usage } from "./args.js";
import { lacking, requireAccess } from "./auth.js";
import { changedFields } from "./compare.js";
import { REDACTED } from "./redact.js";

export const WRITE_FLAGS = { yes: "boolean", "dry-run": "boolean", fingerprint: "string", json: "boolean" };
export const DRY_RUN = "dry-run: nothing was changed";

const sorted = (_key, v) => (v !== null && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v);
export const canonicalText = (v) => JSON.stringify(v, sorted) ?? "";

// What a dry-run prints and the write must be given: over the command, the place it writes to, the item as Google holds it
// (its own fingerprint) and all the write would send. A new item has no fingerprint, and Google may give a deleted one none.
export const fingerprintOf = (where, path, item, change = null) => createHash("sha256").update(canonicalText([where, path, item?.fingerprint ?? "none", change])).digest("hex").slice(0, 16);

// Before any request. A dry-run only reads, so it passes with a read-only sign-in.
export function checkConfirmed(ctx, flags, where, access = "edit") {
  if (flags["dry-run"]) return;
  if (!flags.yes) throw usage(`\`${where}\` is a write: add --yes to send it`, ["Look first: the same command with --dry-run"]);
  if (!flags.fingerprint) throw usage(`\`${where}\` needs --fingerprint <value>`, ["Run the same command with --dry-run in place of --yes: it shows the change and prints the fingerprint"]);
  requireAccess(ctx.env, access);
  ctx.write = access;
}

export function checkFingerprint(flags, name, fingerprint) {
  if (flags["dry-run"] || flags.fingerprint === fingerprint) return;
  throw new AxiError(`\`${name}\` changed since that dry-run, or this command asks for something else than the dry-run did: nothing was sent`, "CHANGED_SINCE", ["Run this very command with --dry-run, look at the change and use the new fingerprint"]);
}

// The fields Google holds otherwise than asked. `added`: it fills in fields a new item was not given; a default that was asked
// for by name (paused: false) counts as given. Parameters asked for always have a `from`.
export function storedOtherwise(asked, stored, added = false) {
  const given = (path) => typeof path?.at(-1) === "string" && (path.reduce((v, k) => v?.[k], asked) ?? undefined) !== undefined;
  return changedFields(asked, stored).filter((d) => !added || d.from || given(d.to)).map((d) => d.field);
}
export function checkStored(what, asked, stored, { added = false, help = [] } = {}) {
  const wrong = storedOtherwise(asked, stored, added);
  if (wrong.length) throw new AxiError(`Tag Manager saved the ${what}, but not as asked. These fields differ: ${wrong.join(", ")}`, "NOT_SAVED", help);
}

export const dryRunHelp = (ctx, fingerprint, access = "edit") => [
  `To send it, run the same command with --yes --fingerprint ${fingerprint} in place of --dry-run`,
  ...[lacking(ctx.env, access)].filter(Boolean).map(({ problem, login }) => `${problem.replace("this", "This")}: a person has to run \`${login}\` first`),
];

// What this tool prints in place of a secret or of code must not go back into the container.
const PLACEHOLDER = /\[left out: \d+ characters; --full shows it\]|\(--full shows all\)/;
export function checkInput(input) {
  const visit = (v) => {
    if (typeof v === "string") return v.includes(REDACTED) || PLACEHOLDER.test(v);
    return v !== null && typeof v === "object" && Object.entries(v).some(([k, x]) => visit(k) || visit(x));
  };
  if (visit(input)) throw usage(`the input holds text gtm-axi prints in place of a hidden or shortened value: writing it would destroy the real one`, ["Leave that field out: an update keeps what it is not given"]);
}
