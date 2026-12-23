// Hides secrets. Commands never call this: they work on raw data, and the one output step (output.js) runs every view and
// every error through it. Two layers: the shape of the data (parameter lists and maps, conditions, entity names) says
// which values are secret, and the values learned that way from what was read are masked wherever else they turn up.

// The one marker a hidden value carries, whole or inside a longer text. Never write a body holding it back to Google.
export const REDACTED = "[REDACTED by gtm-axi]";

const SECRET_NAME = new RegExp(
  [
    "secret|passw(or)?d|passphrase|passcode|token|credential|authori[sz]ation|bearer|signature",
    "(^|_)(pwd|hmac|salt)(_|$)",
    "(^|_)o?auth(_(code|key|header|value|string))?$",
    "(api|access|app|private|server|licen[sc]e|write|client|account|shared|sign|signing|encrypt|encryption|master|service|subscription|auth|security|webhook)_?keys?(_|\\d|$)",
  ].join("|"),
);
export const isSecretName = (name) =>
  typeof name === "string" && SECRET_NAME.test(name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9]+/g, "_").toLowerCase());

const SECRET_VALUES = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g, // JWT
  /\bAIza[\w-]{30,}/g, // Google API key
  /\bya29\.[\w.-]{10,}/g, // Google access token
  /\b1\/\/[\w-]{20,}/g, // Google refresh token
  /\bGOCSPX-[\w-]{10,}/g, // Google client secret
  /\bEAA[A-Za-z0-9]{30,}/g, // Meta access token
  /\b(?:sk|rk)_(?:live|test)_\w{10,}|\bwhsec_\w{10,}/g, // Stripe
  /\bsk-[\w-]{20,}/g, // OpenAI, Anthropic
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, // AWS
  /\bgh[pousr]_\w{30,}|\bgithub_pat_\w{30,}/g,
  /\bxox[abeoprs]-[\w-]{10,}/g, // Slack
  /\bshp(?:at|ca|pa|ss)_\w{20,}/g, // Shopify
  /\bSG\.[\w-]{16,}\.[\w-]{16,}/g, // SendGrid
  /\bpat-(?:na|eu)\d-[\w-]{20,}/g, // HubSpot
  /(?<=\b(?:Bearer|Basic)\s{1,4})[\w.~+/=-]{8,}/gi,
  /(?<=:\/\/[^\s/:@]{0,200}:)[^\s/@{}]+(?=@)/g, // https://user:password@host
];

// Keys whose value names the thing beside it: { name: "api_secret", value: … }, a condition's arg0.
const NAMING_KEY = /(?:name|key|param|parameter|field|header|property|attribute|label|arg0|column_?1)$/i;
const VALUE_KEY = /(?:value|val|data|content)$/i;
// In an entity whose name sounds secret, these say where a value comes from, not what it is.
const PLAIN_KEYS = new Set(["name", "key", "input", "component", "queryKey", "varType", "attribute", "attributeName", "elementId", "elementSelector", "selectorType", "arg0", "eventName", "measurementId", "measurementIdOverride", "tagId", "conversionId", "consentType"]);
const BODY_KEYS = new Set(["html", "javascript", "templateData"]);

const REFERENCES = /^(?:\s*\{\{[^{}]+\}\}\s*)+$/;
const harmless = (v) => v === "" || v === "true" || v === "false" || v === REDACTED || REFERENCES.test(v);
const names = (o) => NAMING_KEY.test(o.key ?? "") && isSecretName(o.value);

const PARAMETER_TYPES = new Set(["template", "integer", "boolean", "list", "map", "triggerReference", "tagReference", "typeUnspecified"]);
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
export const isParameter = (v) => isObject(v) && PARAMETER_TYPES.has(v.type) && ["key", "value", "list", "map"].some((k) => k in v);

// api_secret=abc | "apiSecret": "abc" | setRequestHeader("X-Api-Key", "abc") | API key: abc123
const ASSIGNMENT = /(?<![\w.-])([\w.-]{1,64}(?: [\w.-]{1,64})?)[\\"'`\]]{0,4}\s*([:=,])(\s*)/g;
const ASSIGNED = /\\(["'])([\s\S]*?)\\\1|(["'`])((?:\\[\s\S]|(?!\3)[^\\])*)\3|([^\s"'`&<>,;(){}\\]+)/y;
function hideAssignments(text) {
  let out = "";
  let at = 0;
  for (const m of text.matchAll(ASSIGNMENT)) {
    if (m.index < at || !isSecretName(m[1])) continue;
    ASSIGNED.lastIndex = m.index + m[0].length;
    const v = ASSIGNED.exec(text);
    if (!v) continue;
    const bare = v[5];
    const value = v[2] ?? v[4] ?? bare;
    // an unquoted word after "token: " or "token = " may be prose or code; one with a digit in it is taken for a value
    if (harmless(value) || (bare !== undefined && (m[2] === "," || ((m[2] === ":" || m[3]) && !/^(?=.*\d).{6,}$/.test(bare))))) continue;
    const start = v.index + v[0].indexOf(value);
    out += text.slice(at, start) + REDACTED;
    at = start + value.length;
  }
  return out + text.slice(at);
}

function walker({ text, bodies = true, onSecret = () => {} }) {
  const hide = (v) => {
    if (typeof v === "string" ? harmless(v) : typeof v !== "number") return v;
    onSecret(String(v));
    return REDACTED;
  };
  const body = (v) => `[left out: ${v.length} characters; --full shows it]`;

  function parameter(p, name, secret, entity) {
    const key = p.key ?? name;
    const hidden = secret || isSecretName(key);
    const out = { ...p };
    if (typeof p.key === "string") out.key = text(p.key);
    if (Array.isArray(p.list)) out.list = p.list.map((x) => parameter(x, key, hidden, entity));
    if (Array.isArray(p.map)) out.map = row(p.map, hidden, entity);
    if (p.value !== undefined) {
      if (BODY_KEYS.has(key) && !bodies) out.value = body(String(p.value));
      else if (!["boolean", "triggerReference", "tagReference"].includes(p.type) && (hidden || (entity && !PLAIN_KEYS.has(key)))) out.value = hide(p.value);
      else out.value = text(p.value);
    }
    return out;
  }
  // One table row or condition: when an entry names a secret, all the others are it.
  function row(entries, secret, entity) {
    const naming = entries.findIndex(names);
    return entries.map((e, i) => parameter(e, undefined, secret || (naming >= 0 && i !== naming), entity));
  }
  // An entity's own parameters are many unrelated things, so headerName only says something about headerValue.
  function parameters(list, entity) {
    const stems = list.filter(names).map((p) => p.key.replace(NAMING_KEY, "").toLowerCase());
    return list.map((p) => {
      const key = (p.key ?? "").toLowerCase();
      return parameter(p, undefined, VALUE_KEY.test(key) && stems.some((s) => key.startsWith(s) || key === "value"), entity);
    });
  }
  function hideAll(v) {
    if (Array.isArray(v)) return v.map(hideAll);
    if (isObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === "type" && isParameter(v) ? x : hideAll(x)]));
    return hide(v);
  }
  return function walk(v, key, entity = false) {
    if (typeof v === "string") return BODY_KEYS.has(key) && !bodies ? body(v) : text(v);
    if (Array.isArray(v)) {
      if (!v.length || !v.every(isParameter)) return v.map((x) => walk(x, key, entity));
      return v.some((p) => p.key === "arg0") ? row(v, false, entity && !v.some((p) => p.key === "arg0" && p.value === "{{_event}}")) : parameters(v, entity);
    }
    if (!isObject(v)) return v;
    if (isParameter(v)) return parameter(v, key, false, entity);
    // conditions and format options have no name of their own: they belong to the entity around them
    const own = typeof v.name === "string" ? isSecretName(v.name) : entity;
    const named = Object.entries(v).some(([k, x]) => NAMING_KEY.test(k) && isSecretName(x));
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, isSecretName(k) || (named && VALUE_KEY.test(k)) ? hideAll(x) : walk(x, k, own)]));
  };
}

export function createRedactor() {
  const known = new Set();
  const text = (value) => {
    if (typeof value !== "string") return value;
    let s = value;
    for (const secret of known) s = s.replaceAll(secret, REDACTED);
    for (const pattern of SECRET_VALUES) s = s.replace(pattern, REDACTED);
    return hideAssignments(s);
  };
  // A word such as "purchase" under a secret name must not blank that word everywhere.
  const opaque = (v) => /^(?=.*\d)(?=.*[a-z])\S{8,}$/i.test(v);
  const learn = walker({ text: (v) => v, onSecret: (v) => opaque(v) && known.add(v) });
  return {
    learn: (raw) => void learn(raw),
    text,
    clean: (view, { bodies = false } = {}) => walker({ text, bodies })(view),
  };
}
