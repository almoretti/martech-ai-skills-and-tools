// What every write asks for before it is sent: --yes, the fingerprint a dry-run printed, a sign-in that may edit.
import { AxiError } from "axi-sdk-js";
import { usage } from "./args.js";
import { lacking, requireAccess } from "./auth.js";
import { REDACTED } from "./redact.js";

export const WRITE_FLAGS = { yes: "boolean", "dry-run": "boolean", json: "boolean" };
export const DRY_RUN = "dry-run: nothing was changed";

// Google may give a deleted item none.
export const fingerprintOf = (e) => e.fingerprint ?? "none";

// Before any request. A dry-run only reads, so it passes with a read-only sign-in.
export function checkConfirmed(ctx, flags, where, { fingerprint = true, access = "edit" } = {}) {
  if (flags["dry-run"]) return;
  if (!flags.yes) throw usage(`\`${where}\` is a write: add --yes to send it`, ["Look first: the same command with --dry-run"]);
  if (fingerprint && !flags.fingerprint) throw usage(`\`${where}\` needs --fingerprint <value>`, ["Run the same command with --dry-run in place of --yes: it shows the change and prints the fingerprint"]);
  requireAccess(ctx.env, access);
  ctx.write = access;
}

export function checkFingerprint(flags, e) {
  if (flags["dry-run"] || flags.fingerprint === fingerprintOf(e)) return;
  throw new AxiError(`\`${e.name}\` changed since that dry-run: nothing was sent`, "CHANGED_SINCE", ["Run it with --dry-run again, look at the change and use the new fingerprint"]);
}

export const dryRunHelp = (ctx, e, access = "edit") => [
  `To send it, run the same command with --yes${e ? ` --fingerprint ${fingerprintOf(e)}` : ""} in place of --dry-run`,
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
