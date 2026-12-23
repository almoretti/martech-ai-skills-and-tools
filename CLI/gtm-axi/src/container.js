// A container version: one form for what the API sends and what Tag Manager exports, and lookups by id and name.

// Exports write enum values as CUSTOM_EVENT where the API writes customEvent.
const ENUM_KEYS = new Set(["type", "tagFiringOption", "consentStatus", "caseConversionType", "convertToNumber", "usageContext"]);
const camel = (v) => (typeof v === "string" && /^[A-Z][A-Z0-9_]*$/.test(v) ? v.toLowerCase().replace(/_(.)/g, (_, c) => c.toUpperCase()) : v);
function apiEnums(v, key) {
  if (Array.isArray(v)) return v.map((x) => apiEnums(x, key));
  if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, apiEnums(x, k)]));
  return ENUM_KEYS.has(key) ? camel(v) : v;
}
const OWN_TYPES = ["tag", "variable", "client", "transformation", "gtagConfig"]; // their type is a code such as `html`, not an enum
export function normalise(version) {
  const out = apiEnums(version);
  for (const list of OWN_TYPES) if (version[list]) out[list] = out[list].map((e, i) => ({ ...e, type: version[list][i].type }));
  return out;
}

const KINDS = {
  html: "Custom HTML", img: "Custom Image", googtag: "Google tag", gaawc: "GA4 configuration", gaawe: "GA4 event", ua: "Universal Analytics",
  awct: "Google Ads conversion", sp: "Google Ads remarketing", awud: "Google Ads user-provided data", gclidw: "Conversion Linker",
  flc: "Floodlight counter", fls: "Floodlight sales", baut: "Microsoft Advertising UET", bzi: "LinkedIn Insight",
  c: "Constant", v: "Data layer variable", jsm: "Custom JavaScript", j: "JavaScript variable", k: "First-party cookie", u: "URL", f: "HTTP referrer",
  d: "DOM element", aev: "Auto-event variable", smm: "Lookup table", remm: "Regex table", gas: "Google Analytics settings",
  gtcs: "Google tag configuration settings", gtes: "Google tag event settings", awec: "User-provided data", vis: "Element visibility",
};

// Triggers every web container has; they are in no version, only their ids are used.
const FIRST_BUILT_IN_TRIGGER = 2147479000;
const BUILT_IN_TRIGGERS = { 2147479553: "All Pages", 2147479572: "Consent Initialization - All Pages", 2147479573: "Initialization - All Pages" };

const REFERENCE = /\{\{([^{}]+)\}\}/g;
// Every name in {{…}} an entity holds, anywhere but in its own name and notes.
export function references(entity) {
  const found = new Set();
  const visit = (v) => {
    if (typeof v === "string") for (const [, name] of v.matchAll(REFERENCE)) found.add(name);
    else if (v !== null && typeof v === "object") Object.values(v).forEach(visit);
  };
  const { name, notes, ...rest } = entity;
  visit(rest);
  return [...found];
}
// The variables among them: `_event` and the like are Tag Manager's own.
export const variableNames = (entity) => references(entity).filter((name) => !name.startsWith("_"));

export const groupMembers = (trigger) => (trigger.type === "triggerGroup" ? (trigger.parameter?.find((p) => p.key === "triggerIds")?.list ?? []).map((m) => m.value) : []);

// Triggers without a condition that fire on every page: page views and the like, custom events that every page sends,
// and groups of nothing else.
const PAGE_TRIGGERS = new Set(["pageview", "domReady", "windowLoaded", "init", "consentInit", "always", "serverPageview"]);
const PAGE_EVENT = /^\^?(?:gtm\.(?:js|dom|load|init|init_consent)|\.[*+])\$?$/;
export function firesEverywhere(trigger, byId = new Map()) {
  if (trigger.filter?.length) return false;
  if (trigger.type === "customEvent") return (trigger.customEventFilter ?? []).some((f) => f.parameter?.some((p) => p.key === "arg1" && PAGE_EVENT.test(p.value ?? "")));
  const members = groupMembers(trigger);
  return PAGE_TRIGGERS.has(trigger.type) || (members.length > 0 && members.every((id) => (byId.has(id) ? byId.get(id).type !== "triggerGroup" && firesEverywhere(byId.get(id), byId) : !(Number(id) < FIRST_BUILT_IN_TRIGGER))));
}

export function indexContainer(version) {
  const [tags, triggers, variables, builtIns, templates] = ["tag", "trigger", "variable", "builtInVariable", "customTemplate"].map((k) => version[k] ?? []);
  const contexts = version.container?.usageContext ?? ["web"];
  const triggerById = new Map(triggers.map((t) => [t.triggerId, t]));
  const templateOf = ({ type = "" }) =>
    type.startsWith("cvt_") ? templates.find((t) => type === `cvt_${t.containerId}_${t.templateId}` || type === `cvt_${t.galleryReference?.galleryTemplateId}`) : undefined;
  return {
    version, tags, triggers, variables, builtIns, templates, templateOf,
    kind: (entity) => KINDS[entity.type] ?? (entity.type?.startsWith("cvt_") ? `Template: ${templateOf(entity)?.name ?? "not found"}` : entity.type),
    trigger: (id) => triggerById.get(id),
    // every built-in trigger fires on all pages, or on all events of a server container
    everyPage: (id) => (triggerById.has(id) ? firesEverywhere(triggerById.get(id), triggerById) : !(Number(id) < FIRST_BUILT_IN_TRIGGER)),
    hasTrigger: (id) => triggerById.has(id) || !(Number(id) < FIRST_BUILT_IN_TRIGGER),
    triggerName(id) {
      if (triggerById.has(id)) return triggerById.get(id).name;
      if (Number(id) < FIRST_BUILT_IN_TRIGGER) return `not found (${id})`;
      return (contexts.some((c) => c === "web" || c === "amp") && BUILT_IN_TRIGGERS[id]) || `built-in trigger ${id}`;
    },
    tagNamed: (name) => tags.find((t) => t.name === name),
    variableNamed: (name) => variables.find((v) => v.name === name),
    builtInNamed: (name) => builtIns.find((v) => v.name === name),
  };
}
