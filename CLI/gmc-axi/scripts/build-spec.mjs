#!/usr/bin/env node
// Regenerates src/methods.json from Google's Merchant API discovery documents (every sub-API, v1).
// Usage: node scripts/build-spec.mjs [dir-with-<api>_v1.json]   (default: fetch from merchantapi.googleapis.com)
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const APIS = ["accounts", "conversions", "datasources", "inventories", "issueresolution", "lfp", "loyaltycustomers", "notifications", "ordertracking", "products", "promotions", "quota", "reports"];
const READ_POSTS = new Set(["reports.search", "renderaccountissues", "renderproductissues"]); // POSTs that only read
const dir = process.argv[2];
const kebab = (s) => s.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
const short = (s = "") => s.replace(/\s+/g, " ").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").trim().slice(0, 200);

const out = [];
for (const api of APIS) {
  const doc = dir
    ? JSON.parse(readFileSync(join(dir, `${api}_v1.json`), "utf8"))
    : await (await fetch(`https://merchantapi.googleapis.com/$discovery/rest?version=${api}_v1`)).json();
  const walk = (resources, trail) => {
    for (const [rn, r] of Object.entries(resources ?? {})) {
      for (const [mn, m] of Object.entries(r.methods ?? {})) {
        // getBusinessInfo on businessInfo -> get; updateCheckoutSettings on checkoutSettings -> update
        const verb = mn.match(/^(get|update|delete)(.+)$/);
        const method = verb && verb[2].toLowerCase() === rn.toLowerCase() ? verb[1] : mn;
        const resp = m.response?.$ref ? doc.schemas[m.response.$ref] : undefined;
        const listKey = resp && Object.entries(resp.properties ?? {}).find(([, p]) => p.type === "array")?.[0];
        out.push({
          resource: kebab(rn),
          method: kebab(method),
          id: m.id,
          api,
          httpMethod: m.httpMethod,
          path: m.path,
          description: short(m.description),
          write: m.httpMethod !== "GET" && !READ_POSTS.has(`${rn}.${mn}`) && !READ_POSTS.has(mn),
          body: !!m.request,
          listKey: m.parameters?.pageToken ? listKey : undefined,
          params: Object.entries(m.parameters ?? {}).map(([name, p]) => ({
            name,
            location: p.location,
            required: p.required || undefined,
            type: p.type,
            pattern: p.pattern,
            enum: p.enum,
            desc: short(p.description),
          })),
        });
      }
      walk(r.resources, [...trail, rn]);
    }
  };
  walk(doc.resources, []);
}
// a resource name must map to one resource path: fail loudly if two APIs collide
const seen = new Map();
for (const m of out) {
  const k = `${m.resource} ${m.method}`;
  if (seen.has(k)) throw new Error(`duplicate command ${k}: ${seen.get(k)} and ${m.id}`);
  seen.set(k, m.id);
}
writeFileSync(new URL("../src/methods.json", import.meta.url), JSON.stringify({ generated: new Date().toISOString().slice(0, 10), methods: out }) + "\n");
console.log(`${out.length} methods, ${out.filter((m) => !m.write).length} read, ${out.filter((m) => m.write).length} write, ${new Set(out.map((m) => m.resource)).size} resources`);
