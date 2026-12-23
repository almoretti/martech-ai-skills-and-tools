// Command-line arguments.
import { AxiError } from "axi-sdk-js";

export const BIN = "gtm-axi";
export const usage = (message, help) => new AxiError(message, "VALIDATION_ERROR", help);

export function parseArgs(args, valid, where) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith("--")) {
      positional.push(a);
      continue;
    }
    let [name, value] = a.slice(2).split(/=(.*)/s, 2);
    if (!Object.hasOwn(valid, name)) {
      throw usage(`unknown flag --${name} for \`${where}\``, [`valid flags: ${Object.keys(valid).map((f) => `--${f}`).join(", ") || "none"}`, `Run \`${BIN} ${where} --help\``]);
    }
    if (valid[name] === "boolean") {
      if (![undefined, "true", "false"].includes(value)) throw usage(`--${name} takes no value`);
      flags[name] = value !== "false";
      continue;
    }
    value ??= args[++i];
    if (!value) throw usage(`--${name} needs a value`, [`Run \`${BIN} ${where} --help\``]);
    if (valid[name] === "strings") (flags[name] ??= []).push(value);
    else flags[name] = value;
  }
  return { flags, positional };
}

export function noMore(positional, where) {
  if (positional.length) throw usage(`unexpected argument: ${positional.join(" ")}`, [`Run \`${BIN} ${where} --help\`; put a name with spaces in quotes`]);
}

const CONTAINER = /^(?:GTM-[A-Z0-9]+|accounts\/\d+\/containers\/\d+)$/i;
// The container comes first; GTM_CONTAINER stands in when it is left out.
export function takeContainer(ctx, positional) {
  const given = CONTAINER.test(positional[0] ?? "") ? positional.shift() : ctx.env.GTM_CONTAINER;
  if (CONTAINER.test(given ?? "")) return /^gtm-/i.test(given) ? given.toUpperCase() : given;
  const wrong = given || positional[0];
  throw usage(wrong ? `\`${wrong}\` is not a container` : "no container given", [
    "Pass GTM-XXXX or accounts/<id>/containers/<id> first, or set GTM_CONTAINER, or read an export with --file <export.json>",
    `Run \`${BIN} accounts\`, then \`${BIN} containers <account>\` to list them`,
  ]);
}
export const isContainer = (s) => CONTAINER.test(s ?? "");
