// Hides secrets. Commands never call this: they work on raw data, and the one output step (output.js) runs every view and
// every error through it. Two layers: the shape of the data (parameter lists and maps, conditions, entity names) says
// which values are secret, and the values learned that way from what was read are masked wherever else they turn up.

// The one marker a hidden value carries, whole or inside a longer text. Never write a body holding it back to Google.
export const REDACTED = "[REDACTED by gtm-axi]";

const SECRET_NAME = new RegExp(
  [
    "secret|passw(or)?d|passphrase|passcode|token|credential|authori[sz]ation|bearer|signature",
    "(^|_)(pwd|hmac|salt)(_|$)",
    "(^|_)pass\\d*$",
    "(^|_)o?auth(_(code|key|header|value|string))?$",
    "(api|access|app|consumer|private|server|licen[sc]e|write|client|account|shared|sign|signing|encrypt|encryption|master|service|subscription|auth|security|webhook)_?keys?(_|\\d|$)",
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
  /(?<=:(?:\\?\/){2}[^\s/:@]{0,200}:)[^\s/?#"'`<>{}]+(?=@)/g, // https://user:password@host
  /(?<=:(?:\\?\/){2})[^\s/:@?#"'`<>{}]+(?=:?@)/g, // https://token@host
  /(?<=(?<![\w.+:@-])(?!(?:mailto|e-?mail|contact|from|to|cc|bcc|sips?|xmpp|acct):)[\w.+-]{1,64}:)[^\s/:@"'`<>{}]+(?=@\w)/gi, // user:password@host
  /(?<=\bhooks\.slack(?:-gov)?\.com(?:\\?\/|%(?:25)*2F)\w{1,40}(?:\\?\/|%(?:25)*2F))(?:\{\{[^{}]+\}\}|[^\s"'`<>?#])+/gi, // Slack webhook
];

// Query parameters that hold a secret under a name too plain to be one elsewhere, and any secret name before an encoded "=".
const PLAIN_QUERY = /(?<=(?:[?&#;]|%(?:25)*(?:3F|26|23))(?:key|sig|signature)=)(?:\{\{[^{}]+\}\}|[^\s&#"'`<>\\])+/gi;
const ENCODED_QUERY = /(%(?:25)*(?:3F|26|23|20)|(?<![\w.~-]))([\w.~-]{1,64})%((?:25)*)3D((?:\{\{[^{}]+\}\}|(?!%\3(?:26|23))[^\s&#"'`<>\\])+)/gi;
const mask = (v) => (harmless(v) ? v : REDACTED);
const hideQueries = (text) =>
  text
    .replace(PLAIN_QUERY, mask)
    .replace(ENCODED_QUERY, (all, _, name, _level, v) => (/^(?:key|sig)$/i.test(name) || isSecretName(name) ? all.slice(0, all.length - v.length) + mask(v) : all));

// Keys whose value names the thing beside it: { name: "api_secret", value: … }, a condition's arg0.
const NAMING_KEY = /(?:name|key|param|parameter|field|header|property|attribute|label|arg0|column_?1)$/i;
const VALUE_KEY = /(?:value|val|data|content)$/i;
// In an entity whose name sounds secret, these say where a value comes from, not what it is.
const PLAIN_KEYS = new Set(["name", "key", "input", "component", "queryKey", "varType", "attribute", "attributeName", "elementId", "elementSelector", "selectorType", "arg0", "eventName", "measurementId", "measurementIdOverride", "tagId", "conversionId", "consentType"]);
const BODY_KEYS = new Set(["html", "javascript", "templateData"]);

const REFERENCES = /^(?:\s*\{\{[^{}]+\}\}\s*)+$/;
// The marker's first word: all of it that a pattern stopping at spaces sees.
const harmless = (v) => v === "" || v === "true" || v === "false" || v === REDACTED || v === REDACTED.split(" ")[0] || REFERENCES.test(v);
const names = (o) => NAMING_KEY.test(o.key ?? "") && isSecretName(o.value);

const PARAMETER_TYPES = new Set(["template", "integer", "boolean", "list", "map", "triggerReference", "tagReference", "typeUnspecified"]);
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
export const isParameter = (v) => isObject(v) && PARAMETER_TYPES.has(v.type) && ["key", "value", "list", "map"].some((k) => k in v);

// api_secret=abc | "apiSecret": "abc" | setRequestHeader("X-Api-Key", "abc") | API key: abc123
const ASSIGNMENT = /(?<![\w.-])([\w.-]{1,64}(?: [\w.-]{1,64})?)[\\"'`\]]{0,4}\s*([:=,])(\s*)/g;
const KEY_AHEAD = /[\\"'`]+\s*:/y; // {"name":"api_secret","value":…}: what follows the comma is a key, see hideJsonLike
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
    KEY_AHEAD.lastIndex = start + value.length;
    if (m[2] === "," && KEY_AHEAD.test(text)) continue;
    out += text.slice(at, start) + REDACTED;
    at = start + value.length;
  }
  return out + text.slice(at);
}

// JSON-like text inside other text (code, notes, a cut-off error): objects and lists are followed without needing valid
// JSON, and the values beside or under a secret name are hidden. Strings are searched in turn.
const JSON_LIKE = /\{\{[^{}"]+\}\}|(?<!\\)(\\+)(["'])((?:(?!(?<!\\)\1\2)[^\n])*)(?:\1\2)?|(?<![\w\\])(?:(["'])((?:\\[\s\S]|(?!\4)[^\\\n])*)\4?|`((?:\\[\s\S]|[^\\`])*)`?)|[=!<>]=+|=>|[{}[\],;:=]|[^\s"'`{}[\](),:;=<>\\]+/g;
function hideJsonLike(source) {
  const leaves = [];
  const cover = []; // +1 where a hidden run of leaves starts, -1 after its end
  const stack = [];
  let frame = { items: [], from: 0 };
  let key; // the leaf before the last ":" or "="
  let last; // the item just read, a key if ":" follows
  const close = () => {
    const isName = (i) => i.leaf && isSecretName(i.leaf.content);
    const named = frame.items.some((i) => i.key && NAMING_KEY.test(i.key.content) && isName(i));
    const cell = frame.array && stack.at(-1)?.array ? frame.items.find(isName) : undefined;
    for (const i of frame.items) {
      const own = i.key && isSecretName(i.key.content) && (!i.leaf || i.leaf.quoted || i.key.quoted);
      if (!own && !(named && i.key && VALUE_KEY.test(i.key.content)) && !(cell && i !== cell)) continue;
      cover[i.from] = (cover[i.from] ?? 0) + 1;
      cover[i.to] = (cover[i.to] ?? 0) - 1;
    }
    if (!stack.length) return false;
    const item = { key: frame.key, from: frame.from, to: leaves.length };
    frame = stack.pop();
    frame.items.push(item);
    return true;
  };
  for (const m of source.matchAll(JSON_LIKE)) {
    const token = m[0];
    if (token === "{" || token === "[") {
      stack.push(frame);
      frame = { array: token === "[", key, items: [], from: leaves.length };
      key = last = undefined;
    } else if (token === "}" || token === "]") {
      close();
      key = last = undefined;
    } else if (token === ":" || token === "=") {
      key = last?.leaf;
      if (last) frame.items.pop();
      if (key) key.isKey = true;
      last = undefined;
    } else if (/^(?:[,;]|[=!<>]=+|=>)$/.test(token)) {
      key = last = undefined;
    } else {
      const quoted = m[3] ?? m[5] ?? m[6];
      const leaf = { content: quoted ?? token, quoted: quoted !== undefined, start: m.index + (quoted === undefined ? 0 : (m[1]?.length ?? 0) + 1) };
      last = { key, leaf, from: leaves.length, to: leaves.length + 1 };
      leaves.push(leaf);
      frame.items.push(last);
      key = undefined;
    }
  }
  while (close());
  let out = "";
  let at = 0;
  let depth = 0;
  leaves.forEach(({ content, quoted, start, isKey }, i) => {
    depth += cover[i] ?? 0;
    if (isKey) return;
    const secret = depth > 0 && !harmless(content) && (quoted || /^-?\d/.test(content));
    if (!secret && !(quoted && /[{[]/.test(content))) return;
    out += source.slice(at, start) + (secret ? REDACTED : hideJsonLike(content));
    at = start + content.length;
  });
  return out + source.slice(at);
}

// A string that is JSON goes through the same walk as the data around it. Undefined: not JSON, or nothing to hide in it.
function insideJson(s, walk) {
  if (!/^\s*[[{"]/.test(s)) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(s);
  } catch {
    return undefined;
  }
  const out = JSON.stringify(walk(parsed));
  return out === JSON.stringify(parsed) ? undefined : out;
}

function walker({ text, bodies = true, onSecret = () => {} }) {
  const hide = (v, sure = true) => {
    if (typeof v === "string" ? harmless(v) : typeof v !== "number") return v;
    if (sure) onSecret(String(v));
    return REDACTED;
  };
  const body = (v) => `[left out: ${v.length} characters; --full shows it]`;

  function parameter(p, name, secret, entity, inList = false) {
    const key = p.key ?? name;
    const hidden = secret || isSecretName(key);
    const out = { ...p };
    if (typeof p.key === "string") out.key = text(p.key);
    if (Array.isArray(p.list)) out.list = inList ? row(p.list, hidden, entity, key) : p.list.map((x) => parameter(x, key, hidden, entity, true));
    if (Array.isArray(p.map)) out.map = row(p.map, hidden, entity);
    if (p.value !== undefined) {
      if (BODY_KEYS.has(key) && !bodies) out.value = body(String(p.value));
      else if (!["boolean", "triggerReference", "tagReference"].includes(p.type) && (hidden || (entity && !PLAIN_KEYS.has(key)))) out.value = hide(p.value, hidden); // an entity's name is a guess: not learned
      else out.value = text(p.value);
    }
    return out;
  }
  // One table row or condition: when an entry names a secret, all the others are it.
  function row(entries, secret, entity, name) {
    const naming = entries.findIndex((e) => names(e) || (e.key === undefined && isSecretName(e.value)));
    return entries.map((e, i) => parameter(e, name, secret || (naming >= 0 && i !== naming), entity, true));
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
    if (isObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [text(k), k === "type" && isParameter(v) ? x : hideAll(x)]));
    return hide(v);
  }
  // [["api_secret", "x"]]: only a list inside a list is a row; a plain list of names says nothing about its neighbours.
  function cells(list, key, entity) {
    const naming = list.findIndex(isSecretName);
    return naming < 0 ? walk(list, key, entity) : list.map((x, i) => (i === naming ? text(x) : hideAll(x)));
  }
  function walk(v, key, entity = false) {
    if (typeof v === "string") return BODY_KEYS.has(key) && !bodies ? body(v) : text(v);
    if (Array.isArray(v)) {
      if (!v.length || !v.every(isParameter)) return v.map((x) => (Array.isArray(x) ? cells(x, key, entity) : walk(x, key, entity)));
      return v.some((p) => p.key === "arg0") ? row(v, false, entity && !v.some((p) => p.key === "arg0" && p.value === "{{_event}}")) : parameters(v, entity);
    }
    if (!isObject(v)) return v;
    if (isParameter(v)) return parameter(v, key, false, entity);
    // conditions and format options have no name of their own: they belong to the entity around them
    const own = typeof v.name === "string" ? isSecretName(v.name) : entity;
    const named = Object.entries(v).some(([k, x]) => NAMING_KEY.test(k) && isSecretName(x));
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [text(k), isSecretName(k) || (named && VALUE_KEY.test(k)) ? hideAll(x) : walk(x, k, own)]));
  }
  return walk;
}

export function createRedactor() {
  const known = []; // longest first, so that a secret holding another one is replaced whole
  const text = (value) => {
    if (typeof value !== "string") return value;
    const json = insideJson(value, walkText);
    if (json !== undefined) return json;
    let s = value;
    for (const secret of known) s = s.replaceAll(secret, REDACTED);
    for (const pattern of SECRET_VALUES) s = s.replace(pattern, mask);
    return hideAssignments(hideJsonLike(hideQueries(s)));
  };
  const walkText = walker({ text });
  // A word such as "purchase" under a secret name must not blank that word everywhere.
  const opaque = (v) => /^(?=.*\d)(?=.*[a-z])\S{8,}$/i.test(v);
  const learn = walker({
    text(v) {
      if (typeof v === "string") insideJson(v, learn);
      return v;
    },
    onSecret: (v) => opaque(v) && !known.includes(v) && known.push(v),
  });
  return {
    learn(raw) {
      learn(raw);
      // An environment's code opens its drafts to anyone: hidden everywhere, whatever it looks like.
      JSON.stringify(raw, (key, v) => {
        if (key === "authorizationCode" && typeof v === "string" && v && !known.includes(v)) known.push(v);
        return v;
      });
      known.sort((a, b) => b.length - a.length);
    },
    text,
    clean: (view, { bodies = false } = {}) => walker({ text, bodies })(view),
  };
}
