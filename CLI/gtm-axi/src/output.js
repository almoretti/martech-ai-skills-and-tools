// The one way out: every view a command returns, and every error, is redacted here and only then laid out for reading.
// Commands put raw parameters under `settings` or `parameters` and raw conditions under `conditions` or `enabled_when`.
import { AxiError } from "axi-sdk-js";
import { rowsDoc } from "./json.js";

const CELL = 200; // characters of settings shown per table row without --full
const PARAMETERS = new Set(["settings", "parameters"]);
const CONDITIONS = new Set(["conditions", "enabled_when"]);

const value = (p) => (p.list ? p.list.map(value) : p.map ? toObject(p.map) : (p.value ?? ""));
const toObject = (parameters) => Object.fromEntries(parameters.map((p) => [p.key, value(p)]));
const toText = (o) => Object.entries(o).map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join("; ");
const cut = (s, full) => (full || s.length <= CELL ? s : `${s.slice(0, CELL)}... (--full shows all)`);

function conditionText({ type, parameter = [] }) {
  const { arg0 = "", arg1 = "", negate, ignore_case: anyCase } = toObject(parameter);
  return `${arg0} ${negate === "true" ? "not " : ""}${type} ${arg1}${anyCase === "true" ? " (any case)" : ""}`;
}

function layOut(v, { json, full }, key, inRow = false) {
  const nested = (x, k, row) => layOut(x, { json, full }, k, row);
  if (Array.isArray(v)) {
    if (CONDITIONS.has(key)) return json ? v.map(conditionText) : v.map(conditionText).join(" and ");
    if (PARAMETERS.has(key)) return json || !inRow ? toObject(v) : cut(toText(toObject(v)), full);
    if (inRow && !json && v.every((x) => typeof x === "string")) return v.join("; ");
    return v.map((x) => nested(x, undefined, true));
  }
  if (v === null || typeof v !== "object") return v;
  return Object.fromEntries(Object.entries(v).flatMap(([k, x]) => (x === undefined ? [] : [[k, nested(x, k, inRow)]])));
}

const redactError = (redactor, err) =>
  new AxiError(redactor.text(err?.message ?? String(err)), err instanceof AxiError ? err.code : "UNKNOWN", (err?.suggestions ?? []).map(redactor.text));

// `rows` names the key of the view that becomes `rows` in JSON; `more` says that some were cut off.
export function present(ctx, run) {
  return async (args) => {
    try {
      const { view, rows, more = false, full = false } = await run(args);
      const out = layOut(ctx.redactor.clean(view, { bodies: full }), { json: ctx.json, full });
      return ctx.json && rows ? rowsDoc(out, rows, { more }) : out;
    } catch (err) {
      throw redactError(ctx.redactor, err);
    }
  };
}
