// Checks every GAQL field in src/reports.js against Google's published metadata for an API version:
//   1. the field exists in the REST discovery doc (https://googleads.googleapis.com/$discovery/rest?version=vNN)
//   2. the FROM resource's field page (https://developers.google.com/google-ads/api/fields/vNN/<resource>) lists it,
//      or lists its resource under "Attributed resources" or "Segmenting resources", i.e. it can be selected with that resource.
// Usage: node scripts/check-fields.mjs [v26]     (network; no credentials)
import { REPORTS } from "../src/reports.js";
import { API_VERSION } from "../src/cli.js";

const v = process.argv[2] ?? API_VERSION;
const disc = await (await fetch(`https://googleads.googleapis.com/$discovery/rest?version=${v}`)).json();
const S = disc.schemas;
const V = v.toUpperCase();
const pascal = (s) => s.replace(/(^|_)([a-z0-9])/g, (_, __, c) => c.toUpperCase());
const camel = (s) => s.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());
const root = (r) => S[`GoogleAdsGoogleads${V}${r === "metrics" || r === "segments" ? "Common" : "Resources"}__${pascal(r)}`];

function exists(field) {
  const [r, ...rest] = field.split(".");
  let node = root(r);
  for (const part of rest) {
    const p = node?.properties?.[camel(part)];
    if (!p) return false;
    const ref = p.$ref ?? p.items?.$ref;
    node = ref ? S[ref] : p;
  }
  return !!node;
}

const fieldsOf = (q) => [
  ...q.fields, ...(q.more ?? []), ...Object.values(q.filters ?? {}), ...(q.detail ?? []).map((d) => d[1]),
  ...(q.status ? [q.status] : []), ...(q.range ? [q.range.field] : []), ...Object.values(q.enums ?? {}).map((e) => e[0]),
  ...(q.where ?? []).map((w) => w.split(" ")[0]), ...(q.order ? [q.order.split(" ")[0]] : []),
];

const pages = {};
let bad = 0;
for (const [name, q] of Object.entries(REPORTS)) {
  pages[q.from] ??= await (await fetch(`https://developers.google.com/google-ads/api/fields/${v}/${q.from}`)).text();
  for (const f of new Set(fieldsOf(q))) {
    const problems = [];
    if (!exists(f)) problems.push("not in the discovery doc");
    const r = f.split(".")[0];
    const attributed = [...pages[q.from].replace(/<[^>]*>/g, " ").matchAll(/(?:Attributed|Segmenting) resources(.*?)Fields from the preceding/gs)].flatMap((m) => m[1].split(/\s+/));
    if (r === q.from || r === "metrics" || r === "segments" ? !pages[q.from].includes(f) : !attributed.includes(r)) problems.push(`not selectable with ${q.from}`);
    if (problems.length) {
      bad++;
      console.log(`${name}: ${f}: ${problems.join(", ")}`);
    }
  }
}
console.log(bad ? `${bad} problem(s) for ${v}` : `all report fields check out for ${v}`);
process.exitCode = bad ? 1 : 0;
