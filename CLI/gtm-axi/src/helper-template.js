// The three parts of the test helper, and how to recognise them: a custom template, a trigger that fires on every event
// and one tag. The tag reports what fired to one function that only the browser of `gtm-axi test` has.
import { changedFields } from "./compare.js";
import { canonicalText } from "./confirm.js";
import { request, requestAll } from "./http.js";

export const HELPER = "gtm-axi test helper"; // the exact name of all three
const MARK = "[gtm-axi-test-helper]"; // in the notes of all three: a name alone proves nothing
export const REPORT = "gtmAxiTestReport";
export const HELPER_WARNING = `the ${HELPER} is in this draft: it does nothing for visitors, but take it out with \`gtm-axi test-helper remove\` before the version meant for Live`;
const NOTES = `Made by gtm-axi (test-helper add), for tests only; does nothing for visitors. Take it out with: gtm-axi test-helper remove ${MARK}`;

const text = (string) => ({ type: 1, string });
const yes = (boolean) => ({ type: 8, boolean });
const permission = (publicId, param) => ({ instance: { key: { publicId, versionId: "1" }, param }, clientAnnotations: { isEditedByUser: true }, isRequired: true });
const PERMISSIONS = [
  permission("read_event_metadata", []),
  permission("access_globals", [{ key: "keys", value: { type: 2, listItem: [{ type: 3, mapKey: ["key", "read", "write", "execute"].map(text), mapValue: [text(REPORT), yes(false), yes(false), yes(true)] }] } }]),
  permission("read_data_layer", [{ key: "allowedKeys", value: text("specific") }, { key: "keyPatterns", value: { type: 2, listItem: [text("event")] } }]), // the event's name, nothing else
];
const INFO = { type: "TAG", id: "cvt_temp_public_id", version: 1, securityGroups: [], displayName: HELPER, brand: { id: "brand_dummy", displayName: "" }, description: "Reports which tags fired to the browser of gtm-axi test. Does nothing for visitors.", containerContexts: ["WEB"] };
// addEventCallback tells about the current event only, so the tag runs on each one. For a visitor the function does not
// exist, callInWindow gives undefined, and that is all.
const CODE = `const addEventCallback = require('addEventCallback');
const callInWindow = require('callInWindow');
const copyFromDataLayer = require('copyFromDataLayer');

const event = copyFromDataLayer('event');
const number = callInWindow('${REPORT}', event);
if (number) {
  addEventCallback((containerId, eventData) => {
    callInWindow('${REPORT}', event, number, containerId, eventData.tags);
  });
}
data.gtmOnSuccess();`;
const section = (name, content) => `___${name}___\n\n${typeof content === "string" ? content : JSON.stringify(content, null, 2)}\n\n\n`;

export const bodies = {
  customTemplate: () => ({
    name: HELPER,
    templateData: section("INFO", INFO) + section("TEMPLATE_PARAMETERS", []) + section("SANDBOXED_JS_FOR_WEB_TEMPLATE", CODE) + section("WEB_PERMISSIONS", PERMISSIONS) + section("TESTS", "scenarios: []") + section("NOTES", NOTES),
  }),
  trigger: () => ({
    name: HELPER,
    type: "customEvent",
    customEventFilter: [{ type: "matchRegex", parameter: [{ type: "template", key: "arg0", value: "{{_event}}" }, { type: "template", key: "arg1", value: ".*" }] }],
    notes: NOTES,
  }),
  tag: ({ containerId, templateId, triggerId }) => ({ name: HELPER, type: typeOf(containerId, templateId), firingTriggerId: [triggerId], tagFiringOption: "oncePerEvent", notes: NOTES }),
};
// Google documents this form nowhere; exports and the API show it.
const typeOf = (containerId, templateId) => `cvt_${containerId}_${templateId}`;

export const isOurs = (e) => e.name === HELPER && [e.notes, e.templateData].some((s) => s?.includes(MARK));

// What a template may do: its code and its permissions, whose order and notes for the editor mean nothing. Google writes the
// text around them anew.
export function essence({ templateData = "" }) {
  const section = (name) => new RegExp(`^___${name}___$([\\s\\S]*?)(?=^___\\w+___$|(?![\\s\\S]))`, "m").exec(templateData.replaceAll("\r\n", "\n"))?.[1].trim() ?? "";
  let permissions = section("WEB_PERMISSIONS");
  try {
    permissions = JSON.parse(permissions).map(({ instance }) => canonicalText(instance)).sort();
  } catch {} // no list: its text differs from any
  return { code: section("SANDBOXED_JS_FOR_WEB_TEMPLATE"), permissions };
}

const conditions = ({ type, customEventFilter, filter }) => ({ type, customEventFilter, filter });

// The parts in a version or draft, and what is wrong with them when the tag cannot do its work.
export function findHelper(version) {
  const [templates, triggers, tags] = ["customTemplate", "trigger", "tag"].map((key) => (version[key] ?? []).filter(isOurs));
  const [template, trigger, tag] = [templates[0], triggers[0], tags[0]];
  const missing = [[template, "template"], [trigger, "trigger"], [tag, "tag"]].filter(([e]) => !e).map(([, what]) => what);
  const fault = missing.length
    ? `no ${missing.join(", no ")}`
    : tag.paused ? "its tag is paused" : !tag.type?.endsWith(`_${template.templateId}`) || !tag.firingTriggerId?.includes(trigger.triggerId) || tag.blockingTriggerId?.length || tag.tagFiringOption !== "oncePerEvent" ? "its tag was changed"
      : changedFields(conditions(bodies.trigger()), conditions(trigger)).length ? "its trigger was changed" : undefined;
  return { templates, triggers, tags, fault };
}

// The template is made first and removed last, and Google keeps it while a tag uses it: it alone tells whether any of the helper is there.
export async function hasHelper(ctx, { parent, path }) {
  const { features } = await request(ctx, parent);
  if (features && !features.supportTemplates) return false;
  return (await requestAll(ctx, `${path}/templates`, "template")).some(isOurs);
}
