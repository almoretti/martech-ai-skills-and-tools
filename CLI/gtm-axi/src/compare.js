// What differs between two forms of one entity, leaving out what Tag Manager writes by itself (metadata) and what means
// nothing (the order of ids, parameters and conditions; empty and false fields, which the API leaves out).
import { groupMembers } from "./container.js";
import { isParameter as hasContent, isSecretName } from "./redact.js";

// The lists of a version: [key, what one is called, its id]. Built-in variables have no id: there is one of each type.
export const ENTITIES = [
  ["tag", "tag", "tagId"], ["trigger", "trigger", "triggerId"], ["variable", "variable", "variableId"], ["builtInVariable", "built-in variable", "type"],
  ["customTemplate", "template", "templateId"], ["gtagConfig", "Google tag settings", "gtagConfigId"], ["folder", "folder", "folderId"], ["zone", "zone", "zoneId"],
  ["client", "client", "clientId"], ["transformation", "transformation", "transformationId"],
];
// uniqueTriggerId and a gallery template's signature are computed by Google.
const METADATA = new Set(["accountId", "containerId", "workspaceId", "path", "fingerprint", "tagManagerUrl", "uniqueTriggerId", "signature", ...ENTITIES.map(([, , id]) => id).filter((id) => id !== "type")]);

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isParameter = (v) => hasContent(v) || (isObject(v) && Object.keys(v).join() === "type"); // {type: template} is an empty text
const isCondition = (v) => isObject(v) && Array.isArray(v.parameter);
const isReference = (v) => ["string", "number"].includes(typeof v) || (isParameter(v) && ["triggerReference", "tagReference"].includes(v.type));
const byText = (list) => [...list].sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
const NOTHING = new Set(["", "false", "[]", "{}", '""']);

// Equal settings have equal canonical forms. `types` also tells the text "5" from the integer 5. Google returns numbers, and the
// value of any parameter, as text; other booleans, such as `paused`, stay what they are.
function canonical(v, types, key) {
  if (Array.isArray(v)) {
    const out = v.map((x) => canonical(x, types));
    return v.every(isReference) || v.every(isCondition) || key === "consentType" ? byText(out) : out;
  }
  if (isParameter(v)) {
    const value = v.list ? canonical(v.list, types, key) : v.map ? byText(v.map.map((p) => [p.key, canonical(p, types)])) : String(v.value ?? "");
    return types ? [v.type, value, ...(v.isWeakReference ? ["weak"] : [])] : value;
  }
  if (isCondition(v)) return [v.type, byText(v.parameter.filter((p) => !(["negate", "ignore_case"].includes(p.key) && String(p.value) === "false")).map((p) => [p.key, canonical(p, types)]))];
  if (isObject(v)) return byText(Object.entries(v).filter(([k]) => !METADATA.has(k)).map(([k, x]) => [k, canonical(x, types, k)]).filter(([, x]) => !NOTHING.has(JSON.stringify(x))));
  if (key === "consentStatus" && v === "notSet") return ""; // the default
  return typeof v === "number" ? String(v) : v;
}

// Every setting of an entity by name, with where it is: parameters by their key, objects by their fields.
function settings(entity) {
  const found = new Map();
  const add = (field, v, path, key) => found.set(field, { path, value: JSON.stringify(canonical(v, false, key)), typed: JSON.stringify(canonical(v, true, key)) });
  const visit = (object, prefix, at) => {
    for (const [k, v] of Object.entries(object)) {
      const path = [...at, k];
      if (METADATA.has(k) || v === undefined || v === null) continue;
      if (k === "parameter") v.forEach((p, i) => add(`parameter.${p.key}`, p, [...path, i]));
      else if (isParameter(v)) {
        // an empty text can be a setting (turn null into ""), an empty map or list is none
        if (!["list", "map"].includes(v.type) || (v.list ?? v.map)?.length) add(prefix + k, v, path, k);
      } else if (isObject(v)) visit(v, `${prefix}${k}.`, path);
      else if (!NOTHING.has(JSON.stringify(canonical(v, false, k)))) add(prefix + k, v, path, k);
    }
  };
  visit(entity, "", []);
  return found;
}

// The fields that differ: `from` and `to` lead to the two values, undefined where there is none.
export function changedFields(before, after) {
  const [a, b] = [settings(before), settings(after)];
  return [...new Set([...a.keys(), ...b.keys()])]
    .filter((field) => a.get(field)?.typed !== b.get(field)?.typed)
    .map((field) => ({ field, from: a.get(field)?.path, to: b.get(field)?.path, only_types: a.get(field)?.value === b.get(field)?.value }));
}

// Two entities with the same text here do the same: only names, notes and folders may differ.
export const sameness = (entity) => JSON.stringify(byText([...settings(entity)].filter(([field]) => !["name", "notes", "parentFolderId"].includes(field)).map(([field, { typed }]) => [field, typed])));

export const date = (ms) => (ms && ms !== "0" ? new Date(Number(ms)).toISOString() : undefined);

// The entity with names in place of ids and dates in place of milliseconds; every value stays where it was.
export function readable(c, entity) {
  const trigger = (id) => (c.trigger(id) ? `${c.trigger(id).name} (${id})` : c.triggerName(id));
  const out = { ...entity };
  for (const key of ["firingTriggerId", "blockingTriggerId", "enablingTriggerId", "disablingTriggerId"]) if (out[key]) out[key] = out[key].map(trigger);
  for (const key of ["scheduleStartMs", "scheduleEndMs"]) if (out[key]) out[key] = date(out[key]) ?? "";
  if (out.parentFolderId) out.parentFolderId = c.version.folder?.find((f) => f.folderId === out.parentFolderId)?.name ?? out.parentFolderId;
  if (groupMembers(entity).length) out.parameter = out.parameter.map((p) => (p.key === "triggerIds" ? { ...p, list: p.list.map((m) => ({ ...m, value: trigger(m.value) })) } : p));
  return out;
}

// What differs, in the form output.js lays out: both entities with the paths of the changed fields. `before` or `after`
// is undefined for one that is created or deleted; `from` and `to` are the containers the ids are looked up in.
export function fieldChanges(from, to, before = {}, after = {}) {
  // output.js picks the values after hiding secrets, which takes the whole entity. When one of its two names sounds
  // secret, both sides are treated so; the real names are kept under `called`.
  const name = [before.name, after.name].find(isSecretName) ?? after.name ?? before.name;
  const side = (c, e) => ({ ...readable(c, e), name, called: e.name });
  const named = (path) => (path?.[0] === "name" ? ["called"] : path);
  return { from: side(from, before), to: side(to, after), paths: changedFields(before, after).map((p) => ({ ...p, from: named(p.from), to: named(p.to) })) };
}
