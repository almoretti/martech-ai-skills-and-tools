#!/usr/bin/env node
// Regenerates src/endpoints.json from Ahrefs' published OpenAPI spec: every read operation, with its parameters,
// plan tier and unit cost. Write operations (x-agentic-access consequence != read) are left out on purpose.
// Usage: node scripts/build-spec.mjs [path-or-url]   (default https://docs.ahrefs.com/openapi.json)
import { readFileSync, writeFileSync } from "node:fs";

const src = process.argv[2] ?? "https://docs.ahrefs.com/openapi.json";
const spec = src.startsWith("http") ? await (await fetch(src)).json() : JSON.parse(readFileSync(src, "utf8"));
const deref = (o) => {
  while (o && o.$ref) o = o.$ref.slice(2).split("/").reduce((cur, k) => cur[k], spec);
  return o;
};
const short = (s = "") => s.replace(/\s+/g, " ").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").trim().slice(0, 160);
const typeOf = (sc) => (Array.isArray(sc.type) ? sc.type.find((t) => t !== "null") : sc.type) ?? (sc.oneOf ? "string" : "string");

const ops = [];
for (const [path, item] of Object.entries(spec.paths)) {
  const methods = Object.keys(item).filter((m) => ["get", "post"].includes(m));
  const m = methods.includes("get") ? "get" : methods[0]; // a GET and a POST of the same report: keep the GET
  if (!m) continue;
  const op = item[m];
  if (op["x-agentic-access"]?.consequence !== "read") continue;
  let params = (op.parameters ?? []).map(deref).map((p) => ({ name: p.name, sc: deref(p.schema ?? {}), required: !!p.required, desc: p.description }));
  if (op.requestBody) {
    const body = deref(deref(op.requestBody).content?.["application/json"]?.schema ?? {});
    const req = new Set(body.required ?? []);
    params = Object.entries(body.properties ?? {}).map(([name, sc]) => ({ name, sc: deref(sc), required: req.has(name), desc: deref(sc).description }));
  }
  const [, tool, ...rest] = path.split("/");
  const cost = op["x-ahrefs-unit-cost"] ?? {};
  const plan = op["x-ahrefs-plan"] ?? {};
  ops.push({
    tool,
    name: rest.join("/"),
    method: m.toUpperCase(),
    path,
    summary: short(op.summary),
    description: short(op.description),
    plan: [plan.plan, ...(plan["add-ons"] ?? [])].filter(Boolean).join(" + ") || undefined,
    cost: cost.kind ? { kind: cost.kind, minimum: cost.minimum, fields: cost.fields } : undefined,
    params: params
      .filter((p) => p.name !== "output")
      .map((p) => ({
        name: p.name,
        type: typeOf(p.sc),
        required: p.required || undefined,
        default: p.sc.default,
        enum: p.sc.enum,
        desc: short(p.desc),
      })),
  });
}
const out = new URL("../src/endpoints.json", import.meta.url);
writeFileSync(out, JSON.stringify({ source: /^https?:/.test(src) ? src : "https://docs.ahrefs.com/openapi.json", generated: new Date().toISOString().slice(0, 10), endpoints: ops }) + "\n");
const byTool = ops.reduce((a, o) => ((a[o.tool] = (a[o.tool] ?? 0) + 1), a), {});
console.log(`${ops.length} read endpoints`, byTool);
