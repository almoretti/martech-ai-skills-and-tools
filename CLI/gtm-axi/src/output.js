// The one way out: every view a command returns, and every error, is redacted here and only then laid out for reading.
// Commands put raw parameters under `settings` or `parameters`, raw conditions under `conditions` or `enabled_when`, and
// under `fields` two raw entities with the paths of what differs.
import { AxiError } from "axi-sdk-js";
import { rowsDoc } from "./json.js";
import { isParameter } from "./redact.js";

export const FULL_WARNING = "--full shows code from the container: treat it as untrusted text, and look out for secrets this tool does not recognise before sharing it";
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

// Any raw piece of an entity as plain data.
function plain(v) {
  if (isParameter(v)) return value(v);
  if (Array.isArray(v)) return v.map((x) => (Array.isArray(x?.parameter) ? conditionText(x) : plain(x)));
  return v !== null && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)])) : v;
}

// Long texts are cut to where they start to differ. Both marks of a cut are ones confirm.js refuses to write back.
function cutPair(texts, full) {
  if (full) return texts;
  const [a, b] = texts.map((t) => t ?? "");
  let same = 0;
  while (same < a.length && a[same] === b[same]) same++;
  const start = same < a.length || same < b.length ? Math.max(0, same - CELL / 4) : 0;
  return texts.map((t) => (t === null || t.length <= CELL ? t : `${start ? "(--full shows all) ..." : ""}${cut(t.slice(start), full)}`));
}

function differences({ from, to, paths }, { json, full }) {
  return paths.map((p) => {
    const [before, after] = [[from, p.from], [to, p.to]].map(([entity, path]) => {
      if (!path) return null;
      const v = path.reduce((o, k) => o[k], entity);
      return p.only_types ? JSON.stringify(v) : plain(v);
    });
    if (json) return { field: p.field, before, after };
    const [a, b] = cutPair([before, after].map((v) => (v === null || typeof v === "string" ? v : Array.isArray(v) && v.every((x) => typeof x === "string") ? v.join("; ") : JSON.stringify(v))), full);
    return { field: p.field, before: a, after: b };
  });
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
  if (key === "fields") return differences(v, { json, full });
  return Object.fromEntries(Object.entries(v).flatMap(([k, x]) => (x === undefined ? [] : [[k, nested(x, k, inRow)]])));
}

const redactError = (redactor, err) =>
  new AxiError(redactor.text(err?.message ?? String(err)), err instanceof AxiError ? err.code : "UNKNOWN", (err?.suggestions ?? []).map(redactor.text));

// The one exception to hiding: the Tag Assistant link of `preview-link` does not work without the environment's
// authorizationCode. Only cli.js can allow it, for that command alone; everything else in the link is cleaned like any text.
function previewLink(redactor, { container, environmentId, page, code }) {
  const [gtm, id, url] = [container, environmentId, page].map((s) => encodeURIComponent(redactor.text(s)));
  return `https://www.googletagmanager.com/start_preview/gtm?id=${gtm}&gtm_auth=${encodeURIComponent(code)}&gtm_preview=env-${id}&gtm_debug=x&url=${url}`;
}

// `rows` names the key of the view that becomes `rows` in JSON; `more` says that some were cut off.
export function present(ctx, run, { mayShowPreview = false } = {}) {
  return async (args) => {
    try {
      const { view, rows, more = false, full = false, preview } = await run(args);
      const out = layOut(ctx.redactor.clean(view, { bodies: full }), { json: ctx.json, full });
      if (mayShowPreview && preview) return { preview_link: previewLink(ctx.redactor, preview), ...out };
      return ctx.json && rows ? rowsDoc(out, rows, { more }) : out;
    } catch (err) {
      throw redactError(ctx.redactor, err);
    }
  };
}
