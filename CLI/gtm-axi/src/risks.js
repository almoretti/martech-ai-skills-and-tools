// What a person should look at before a change to a draft goes live. These say "look here", not "this is wrong"; no
// flag does not mean harmless.
import { firesEverywhere } from "./container.js";
import { changedFields } from "./compare.js";

// The host of every absolute address in an entity's parameters or template code; //host counts after a quote, "=" or "(",
// with white space between them too, which JSON writes as \n or \u000b. Looking ahead for the slash first keeps it fast.
const HOST = /(?:https?:|(?<!\\)(?=\\*\/)(?<=["'`=(](?:\s|\\+(?:[bfnrt]|u00[01][\da-f]))*))(?:\\*\/){2}((?:\{\{[^{}]+\}\}|[^\s/\\"'`<>?#,;(){}])+)/gi;
const hosts = (entity) => [...JSON.stringify([entity.parameter, entity.templateData]).matchAll(HOST)].map(([, host]) => host.split("@").pop()).map((h) => (h.includes("{{") ? h : h.toLowerCase()));

export function risks(c, item, before = {}, after) {
  if (!after) return [];
  const found = [];
  if (item === "tag" && after.type === "html") found.push("custom HTML");
  if (item === "variable" && after.type === "jsm") found.push("custom JavaScript");
  if (item === "customTemplate" && after.templateData && after.templateData !== before.templateData) found.push("custom JavaScript");
  const old = new Set(hosts(before));
  for (const host of new Set(hosts(after))) if (!old.has(host)) found.push(`new script host: ${host}`);
  if (item === "tag") for (const id of after.firingTriggerId ?? []) if (c.everyPage(id)) found.push(`fires on all pages: ${c.triggerName(id)}`);
  if (item === "trigger" && firesEverywhere(after, new Map(c.triggers.map((t) => [t.triggerId, t])))) found.push("fires on all pages");
  if (changedFields(before, after).some(({ field }) => field.startsWith("consentSettings"))) found.push("consent settings changed");
  return found;
}
