#!/usr/bin/env node
// Regenerates src/reports.json from Microsoft's published Reporting Service v13 WSDL: every report request type with
// its valid columns, whether it takes an aggregation and a time range, and its scope type. The CLI uses it to list
// report types, show their columns in --help, and reject a bad column before any request is sent.
// Usage: node scripts/build-reports.mjs [path-or-url]
import { readFileSync, writeFileSync } from "node:fs";

const src = process.argv[2] ?? "https://reporting.api.bingads.microsoft.com/Api/Advertiser/Reporting/v13/ReportingService.svc?singleWsdl";
const x = src.startsWith("http") ? await (await fetch(src)).text() : readFileSync(src, "utf8");
const block = (kind, name) => x.match(new RegExp(`<xs:${kind} name="${name}">([\\s\\S]*?)</xs:${kind}>`))?.[1] ?? "";
const enumOf = (name) => [...block("simpleType", name).matchAll(/enumeration value="(\w+)"/g)].map((m) => m[1]);

const types = {};
for (const [, type] of x.matchAll(/<xs:complexType name="(\w+ReportRequest)">/g)) {
  const body = block("complexType", type);
  const field = (n) => body.match(new RegExp(`name="${n}"[^>]*type="\\w+:(\\w+)"`))?.[1];
  const colType = field("Columns")?.replace(/^ArrayOf/, "");
  types[type] = {
    columns: colType ? enumOf(colType) : [],
    aggregation: !!field("Aggregation"),
    time: !!field("Time"),
    scope: field("Scope") ?? null,
  };
}
const out = {
  source: "Microsoft Advertising Reporting Service v13 WSDL",
  aggregations: enumOf("ReportAggregation"),
  periods: enumOf("ReportTimePeriod"),
  types,
};
writeFileSync(new URL("../src/reports.json", import.meta.url), JSON.stringify(out) + "\n");
console.error(`wrote ${Object.keys(types).length} report types`);
