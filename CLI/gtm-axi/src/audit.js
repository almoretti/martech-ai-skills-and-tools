// Things in a web container worth checking. Only what the version itself proves is listed: what a rule cannot know for
// sure (a reference inside template code, a gallery template that is not found) is left out.
import { groupMembers, references } from "./container.js";
import { ENTITIES, sameness } from "./compare.js";

const ID = { tag: "tagId", trigger: "triggerId", variable: "variableId", zone: "zoneId", "Google tag settings": "gtagConfigId" };
const label = (item, e) => `${item} ${e.name ? `${e.name} ` : ""}(${e[ID[item]]})`;

// Ids of triggers and ids or names of tags used anywhere in the version.
function idsUsed(version) {
  const triggers = new Set();
  const tags = new Set();
  const visit = (v) => {
    if (v === null || typeof v !== "object") return;
    if (v.type === "triggerReference") triggers.add(v.value);
    if (v.type === "tagReference") tags.add(v.value);
    for (const [k, x] of Object.entries(v)) {
      if (/TriggerId$/.test(k) && Array.isArray(x)) x.forEach((id) => triggers.add(id));
      visit(x);
    }
  };
  visit(version);
  (version.trigger ?? []).flatMap(groupMembers).forEach((id) => triggers.add(id));
  return { triggers, tags };
}

// Everything in the version that refers to this tag, trigger or variable.
export function usersOf(version, item, e) {
  const uses = (key, x) => {
    if (item === "variable") return references(x).some((n) => n === e.name || n.trim() === e.name);
    const used = idsUsed({ [key]: [x] });
    if (item === "trigger") return used.triggers.has(e.triggerId);
    return used.tags.has(e.tagId) || used.tags.has(e.name) || [...(x.setupTag ?? []), ...(x.teardownTag ?? [])].some((s) => s.tagName === e.name);
  };
  return ENTITIES.flatMap(([key, label, id]) => (version[key] ?? []).filter((x) => x !== e && uses(key, x)).map((x) => ({ item: label, id: x[id], name: x.name })));
}

// Same key, more than one entity.
function groups(entities, keyOf) {
  const found = new Map();
  for (const e of entities) {
    const key = keyOf(e);
    if (key) found.set(key, [...(found.get(key) ?? []), e]);
  }
  return [...found.values()].filter((g) => g.length > 1);
}

export function audit(c, now) {
  const { version, tags, triggers, variables } = c;
  const rows = [];
  const add = (check, item, e, detail, related = [], level = "check") => rows.push({ level, check, item, id: e[ID[item]] ?? "", name: e.name, detail, related });

  const ended = (t) => Number(t.scheduleEndMs ?? 0) > 0 && Number(t.scheduleEndMs) < now;
  const used = idsUsed(version);
  const sequenced = (t) => [...(t.setupTag ?? []), ...(t.teardownTag ?? [])].map((s) => s.tagName);
  const runByOthers = (tag) => used.tags.has(tag.tagId) || used.tags.has(tag.name) || tags.some((t) => t !== tag && sequenced(t).includes(tag.name));
  for (const t of tags) {
    if (t.paused) add("paused tag", "tag", t, "paused: does not fire");
    else if (ended(t)) add("schedule ended", "tag", t, `its schedule ended ${new Date(Number(t.scheduleEndMs)).toISOString()}`);
    if (!t.paused && !t.firingTriggerId?.length && !runByOthers(t)) add("no trigger", "tag", t, "no firing trigger, and no other tag runs it as setup or teardown");
    if (t.type === "ua") add("Universal Analytics", "tag", t, "Google has shut Universal Analytics down");
  }

  // Every list of the version counts, templates and Google tag settings too. A name Tag Manager may trim counts as well.
  const names = new Set(Object.values(version).filter(Array.isArray).flat().flatMap(references).flatMap((n) => [n, n.trim()]));
  for (const t of triggers) if (!used.triggers.has(t.triggerId)) add("unused trigger", "trigger", t, "no tag, trigger group or zone uses it");
  for (const v of variables) if (!names.has(v.name)) add("unused variable", "variable", v, "nothing in this version refers to it");

  const missing = new Map();
  const miss = (check, item, wanted, user) => {
    const key = `${check} ${wanted.id ?? wanted.name}`;
    if (!missing.has(key)) missing.set(key, { check, item, wanted, users: new Set() });
    missing.get(key).users.add(user);
  };
  const known = (name) => c.variableNamed(name) || c.builtInNamed(name);
  // {{ x }}, {{#if x}}, {{color: 'red'}}: the text is written for another template language, so its other {{…}} prove nothing either
  const foreign = (name) => !known(name.trim()) && (name !== name.trim() || /^[#/>!&^]|[\r\n'"`;=]/.test(name));
  for (const [item, list] of [["tag", tags], ["trigger", triggers], ["variable", variables], ["zone", version.zone ?? []], ["Google tag settings", version.gtagConfig ?? []]]) {
    for (const e of list) {
      const user = label(item, e);
      const ids = idsUsed({ [item]: [e] });
      for (const id of ids.triggers) if (id && !c.hasTrigger(id)) miss("missing trigger", "trigger", { triggerId: id, id, name: "" }, user);
      if (item === "tag") for (const name of sequenced(e)) if (!c.tagNamed(name)) miss("missing tag", "tag", { name }, user);
      // the parameter holds an id or a name, or takes it from a variable
      for (const tag of ids.tags) if (tag && !tag.includes("{{") && !c.tagNamed(tag) && !tags.some((t) => t.tagId === tag)) miss("missing tag", "tag", { name: tag }, user);
      const wanted = references(e);
      if (!wanted.some(foreign)) for (const name of wanted) if (!name.startsWith("_") && !known(name.trim())) miss("missing variable", "variable", { name }, user);
    }
  }
  const MISSING = { trigger: "not in this version", tag: "not in this version", variable: "not in this version; if it is a built-in variable, it is not switched on" };
  for (const { check, item, wanted, users } of missing.values()) add(check, item, wanted, MISSING[item], [...users]);

  for (const [item, list] of [["tag", tags.filter((t) => !t.paused)], ["trigger", triggers], ["variable", variables]]) {
    for (const [first, ...others] of groups(list, sameness)) add("duplicate", item, first, "same settings under another name", others.map((e) => label(item, e)));
  }

  const parameter = (e, key) => e.parameter?.find((p) => p.key === key)?.value?.trim();
  const googleTagId = (t) => {
    const id = parameter(t, { googtag: "tagId", gaawc: "measurementId" }[t.type]);
    const constant = c.variableNamed(/^\{\{([^{}]+)\}\}$/.exec(id ?? "")?.[1]);
    return constant?.type === "c" ? parameter(constant, "value") : id;
  };
  // The id itself is not printed: it may come from a variable whose name makes its value a secret.
  for (const [first, ...others] of groups(tags.filter((t) => !t.paused && !ended(t)), googleTagId)) {
    add("shared Google tag id", "tag", first, "takes the same Google tag id, or the same variable for it; can be intended", others.map((e) => label("tag", e)), "information");
  }
  return rows;
}
