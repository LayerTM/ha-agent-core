'use strict';

// What is kept out of the audit log: the secrets a command or a tool's arguments
// were typed with. The one definition, used by the prompt server's relay and by
// the console hooks through rootfs/usr/local/lib/audit-mask.sh. Mask first, cut
// to length afterwards: a cut can leave the start of a secret that nothing here
// recognises any more.
//
// After a word that names a secret, everything to the end of the text is hidden.
// Only a few forms, whose end is certain, hide less (`certainEnd`), and only while
// all the text before them is plain shell (`shellState`). A form nobody thought of
// is therefore hidden. Do not add code that works out where other values end.
// JSON needs no guessing and is walked by its structure.
//
// The limit: a secret is known by the name or the shape around it. One passed with
// neither, such as a bare positional argument, is logged as typed.

// The id of a key or credential is no secret.
const NOT_ID = '(?!s?[_-]?id(?![a-z]))';
const KEYS = 'private|access|encryption|network|signing|shared|master|auth|legacy|access_control|authenticated';
// Words that end in `pass` and name no secret. One missing here only hides more.
const NOT_PASS = 'by|com|encom|gyrocom|sur|tres|over|under|low|high|band|multi';
const PART = String.raw`(?:(?<![a-z])|(?<=\\[nrt]))`;
// Short words that end a name (dbpass). Two of them alone are also a command or a
// result.
const SHORT = `(?:(?<!${PART}(?:${NOT_PASS}))pass|pwd|psk)`;
const ALONE = '(?:pass|pwd)';
const WORDS = 'token|passwd|password|passphrase|secret|api[_-]?key|authorization|bearer'
  + `|credential${NOT_ID}|(?:${KEYS})[_-]?key${NOT_ID}`
  + `|${SHORT}(?![a-z]|[_-]through)`;
// The keys of an alarm or lock code (not `code_slot`, which is a position).
const CODE = '(?:user_?code|pin_?code|passcode|code|pin)';
// The field that holds what a name beside it stands for.
const VALUE = '(?:(?:new|old)_)?(?:values?|val|contents?|text|default)|new|old';
// Fields that say what was acted on, never a secret.
const SAFE = '(?:entity_id|entity|device_id|area_id|floor_id|label_id|domain|service|action|code_slot)';
const ID = /^[a-z0-9_]+(?:\.[a-z0-9_]+)?$/;

const START = String.raw`(?:(?<![\w-])|(?<=\\[nrt]))`;
const KEY_END = String.raw`(?=[\\"'\]]*\s*(?:\+?[:=]|%3[ad]|>)|\\*["']\s*,)`;
// A short word alone names a secret only where it is clearly a name: not `pwd > file`.
const SHORT_ALONE = String.raw`${ALONE}(?![\w-])`;
const SHORT_NAME = String.raw`(?<=--arg |[\w-]\.)${SHORT_ALONE}|${SHORT_ALONE}`
  + String.raw`(?=[\\"'\]]*\s*(?:\+?[:=]|%3[ad]|<<)|(?<=<${ALONE})>|(?<!pwd)\\*["']\s*,)`;
// Each word is looked through once, from its start.
const NAMES = String.raw`${START}(?:(?!${SHORT_ALONE})(?=[\w-]*?(?:${WORDS}))[\w-]+|${SHORT_NAME}`
  + String.raw`|--?${CODE}(?![\w-])|${CODE}(?![\w-])${KEY_END}`;
const USER = String.raw`|(?<user>-[A-Za-z]{0,8}?u|--user(?![\w-])))`;
const MARKER = new RegExp(NAMES + USER, 'gi');
// The same where the text gives a secret's name as a value.
const MARKER_LABELLED = new RegExp(String.raw`${NAMES}|(?:${VALUE})(?![\w-])${KEY_END}${USER}`, 'gi');
const LABEL = new RegExp(
  String.raw`(?:[:=,[/]\s*|\s-\s+)(?:\\*["'])?(?!${ALONE}(?![\w.-]))(?:[\w.-]*(?:${WORDS})[\w.-]*|${CODE})(?![\w.-])`
  + String.raw`|(?:name|key|id|field|entity)\\*["']?\s*[:=]\s*(?:\\*["'])?${ALONE}(?![\w.-])`, 'i',
);

// What a value of certain length is made of. No quote, backslash or substitution;
// no %, ?, {, [, < or |, which can stand for a value given elsewhere.
// A name is taken whole: what may end anywhere in it is tried in every way.
const REFERENCE = String.raw`\$(?:[A-Za-z_]\w*(?!\w)|\{[A-Za-z_]\w*\})`;
const PLAIN = String.raw`[\w.~+/=:@*-]`;
const SPACED = String.raw`[\w.~+/=:@,;&!#* -]`;
const SCHEMES = '(?:bearer|basic|token|apikey|digest)';
const SCHEME = String.raw`(?:${SCHEMES}\s+)?`;
const WORD_END = String.raw`(?=\s|$|;\s)`;
const ENVIRONMENT = String.raw`(?:environ(?:\.get)?|env|getenv)[[(]`;
const sticky = (source) => new RegExp(source, 'iy');

const BARE = sticky(String.raw`(?:${PLAIN}|${REFERENCE})+(?:${WORD_END}|(?=,${SAFE}=))`);
const DOUBLE = sticky(String.raw`"(?:${SPACED}|${REFERENCE})+"${WORD_END}`);
const SINGLE = sticky(String.raw`'${SPACED}+'${WORD_END}`);
const TO_DOUBLE = sticky(String.raw`(?:${SPACED}|${REFERENCE})+(?="${WORD_END})`);
const TO_SINGLE = sticky(String.raw`${SPACED}+(?='${WORD_END})`);

// Between a name and its value: in a command, and inside a quoted word.
// A scheme alone is not the value, and what starts with a dash may be a flag.
const NOT_SCHEME = String.raw`(?!["']?${SCHEMES}["']?(?:\s|$))`;
const ASSIGNED = sticky(`=${NOT_SCHEME}`);
const SPACES = sticky(String.raw`[ \t]+(?=["']?[^\s"'-])${NOT_SCHEME}`);
const INSIDE = sticky(String.raw`\s*[:=]\s*(?!${SCHEMES}\s*["'])${SCHEME}(?=[^\s"'])`);
const USER_GAP = sticky(String.raw`=|\s*`);
// 'name': 'value' in the JSON or program text inside a quoted word.
const ENTRY = sticky(String.raw`(["'])\s*:\s*\1${SPACED}+\1(?=\s*[,}])`);
const ENTRY_ENVIRONMENT = sticky(
  String.raw`(["'])\s*:\s*\1${SCHEME}\1\s*\+\s*(?:os\.)?${ENVIRONMENT}\1\w+\1[\])](?=\s*[,}])`,
);

// A name that holds no value: nothing follows it, or it is only referred to.
const NOTHING = sticky(String.raw`[\s"'\\)\]}]*$`);
const NOT_COMPARED = String.raw`(?![\s"')\]}]*(?:[^\s=]{0,2}=|in\b))`;
const REFERRED = sticky(String.raw`(?![\w[:-])${NOT_COMPARED}`);
const REFERRED_BRACES = sticky(String.raw`\}${NOT_COMPARED}`);
const REFERRED_ENVIRONMENT = sticky(String.raw`["'][\])](?=\s*(?:[),;}\]"']|$))${NOT_COMPARED}`);
const ENVIRONMENT_BEFORE = new RegExp(`${ENVIRONMENT}["']$`);
const NEXT_FLAG = sticky(String.raw`\s+--[a-z][a-z-]*(?=[\s=]|$)`);
const DOMAINS = '(?:input_text|input_boolean|input_button|input_select|input_number|sensor|binary_sensor|switch|button|text|select|number|script|automation|lock)';
const ENTITY_BEFORE = new RegExp(String.raw`(?:^|[^\w.-])${DOMAINS}\.$`);
const ENTITY_AFTER = sticky(String.raw`\s*(?:[;|]|&&)|\\*["']?,\s*\\*["']?${SAFE}\\*["']?\s*[:=]`);

// The end of what `pattern` matches at `at`, or -1.
function after(pattern, text, at) {
  pattern.lastIndex = at;
  return pattern.test(text) ? pattern.lastIndex : -1;
}

const REFERENCE_AT = sticky(REFERENCE);

// The quote a position stands inside, '' for none; null from the first place where
// the text is not plain: an escape, a substitution, a parenthesis, a comment, a
// here-document, a quote inside a word. Asked for positions in rising order, so
// the text is gone through once. `opened` is where the quote is.
function shellState(text, shell) {
  const state = { quote: shell ? '' : null, opened: -1 };
  let at = 0;
  const step = () => {
    const c = text[at];
    const next = text[at + 1] ?? ' ';
    const before = text[at - 1] ?? ' ';
    if (state.quote === "'" ? c === '\\' && /["']/.test(next) : c === '\\' || c === '`') return null;
    if (c === '$' && state.quote !== "'" && after(REFERENCE_AT, text, at) < 0) return null;
    if (state.quote) {
      if (c !== state.quote) return state.quote;
      return /[\s;&|]/.test(next) ? '' : null;
    }
    if (c === '"' || c === "'") {
      state.opened = at;
      return /[\s=]/.test(before) ? c : null;
    }
    if (/[()]/.test(c) || (c === '<' && next === '<') || (c === '#' && /[\s;&|]/.test(before))) return null;
    return '';
  };
  return (index) => {
    for (; state.quote !== null && at < index; at += 1) state.quote = step();
    return state;
  };
}

function holdsNothing(text, { start, end }, quote) {
  if (after(NOTHING, text, end) >= 0) return true;
  const before = text.slice(Math.max(0, start - 32), start);
  // The shell's own variables: the working directory, and the one before it.
  const name = text.slice(start, end);
  if (name === 'OLDPWD') return true;
  if (name === 'PWD' && /\$\{?$/.test(before)) return true;
  if (before.endsWith('$')) return after(REFERRED, text, end) >= 0;
  if (before.endsWith('${')) return after(REFERRED_BRACES, text, end) >= 0;
  if (ENVIRONMENT_BEFORE.test(before)) return after(REFERRED_ENVIRONMENT, text, end) >= 0;
  if (ENTITY_BEFORE.test(before)) return after(ENTITY_AFTER, text, end) >= 0;
  return quote === '' && text.startsWith('--', start) && after(NEXT_FLAG, text, end) >= 0;
}

// A value whose end is certain, as [from, to], or null.
function certainEnd(text, { start, end, user }, quote) {
  if (quote === null) return null;
  const span = (from, patterns) => {
    if (from < 0) return null;
    const to = Math.max(...patterns.map((pattern) => after(pattern, text, from)));
    return to < 0 ? null : [from, to];
  };
  if (quote) {
    const from = after(user ? USER_GAP : INSIDE, text, end);
    const flag = from < 0 && (text[start] === '-' || /^bearer$/i.test(text.slice(start, end)));
    return span(flag ? after(SPACES, text, end) : from, [quote === '"' ? TO_DOUBLE : TO_SINGLE])
      ?? span(text[end] === quote ? -1 : end, [ENTRY, ENTRY_ENVIRONMENT]);
  }
  let from = after(user ? USER_GAP : ASSIGNED, text, end);
  if (from < 0 && (text[start] === '-' || /^bearer$/i.test(text.slice(start, end)))) from = after(SPACES, text, end);
  return span(from, [BARE, DOUBLE, SINGLE]);
}

// The single-quoted word that opens at `opened`, when it holds JSON: its end and
// what is written for it.
function quotedJson(text, opened, named) {
  const close = text.indexOf("'", opened + 1);
  if (close < 0 || !/[\s;]/.test(text[close + 1] ?? ' ') || !/^\s*[{[]/.test(text.slice(opened + 1, opened + 64))) return null;
  const masked = maskJson(text.slice(opened + 1, close), named);
  return masked === null ? null : { close, masked };
}

// `name: '` or `"` of a value stays, what it holds goes.
function hidden(value) {
  const entry = /^(["']\s*:\s*)(["'])/.exec(value);
  if (entry) return `${entry[0]}***${entry[2]}`;
  return /^["']/.test(value) ? `${value[0]}***${value[0]}` : '***';
}

// A name with its value inside what a shape hides, `//host:1;password=a@b`: the value
// may go on behind the shape, so a name is left for it. A fixed one, as the word
// found may be part of a password.
const NAMED_INSIDE = new RegExp(
  String.raw`(?<![\w-])(?:(?=[\w-]*?(?:${WORDS}))[\w-]+|${CODE})\+?(?:[:=]|%3[ad])(.*)`, 'is',
);
const hideShape = (_, before, value) => {
  const named = NAMED_INSIDE.exec(value);
  return `${before}***${named ? `password=${named[1]}` : ''}`;
};

const SHAPES = [
  // To the last `@` of the address: a password may hold one itself.
  /(\/\/[^/\s:@"']*:)([^/\s"'?#]+)(?=@)/g,
  // A token standing alone as the user of a URL; a short one is a user name.
  /(\/\/)([^/\s:"'?#]{16,})(?=@)/g,
  /()(?<![\w-])(eyJ[\w-]+\.[\w-]+\.[\w-]+)/g,
];

// `shell`: a command line, where a blank ends a word. In any other text, such as a
// string among JSON arguments, no form of a value has a certain end.
function maskNamed(text, { named, shell }) {
  const labelled = named || LABEL.test(text);
  const marker = labelled ? MARKER_LABELLED : MARKER;
  const stateAt = shellState(text, shell);
  const lastColon = text.lastIndexOf(':');
  let out = '';
  let kept = 0;
  let at = 0;
  let tried = -1;
  let noColonTo = 0;
  for (;;) {
    marker.lastIndex = at;
    const m = marker.exec(text);
    if (!m) return out + text.slice(kept);
    const found = { start: m.index, end: marker.lastIndex, user: m.groups?.user !== undefined };
    const { quote, opened } = stateAt(found.start);
    at = found.end;
    const json = quote === "'" && opened > tried ? quotedJson(text, opened, labelled) : null;
    tried = Math.max(tried, opened);
    if (json) {
      out += `${text.slice(kept, opened + 1)}${json.masked}`;
      kept = json.close;
      at = kept;
      continue;
    }
    // `-u` takes name:password; with no colon after it there is no password.
    if (found.user ? lastColon < at || at < noColonTo : holdsNothing(text, found, quote)) continue;
    const span = certainEnd(text, found, quote);
    const colon = found.user && span ? text.slice(...span).indexOf(':') : 0;
    if (span && colon < 0) {
      // No password here; the words after it are still to be looked at.
      [, noColonTo] = span;
      continue;
    }
    // Before the colon stands one name, or this is not `-u name:password`.
    if (!span || /[\s=,;&%]/.test(text.slice(span[0], span[0] + colon))) return `${out}${text.slice(kept, at)}***`;
    let [from] = span;
    const [, to] = span;
    at = to;
    if (found.user) {
      const close = /["']/.test(text[from]) ? text[from] : '';
      from += colon + 1;
      out += `${text.slice(kept, from)}***${close}`;
    } else out += text.slice(kept, from) + hidden(text.slice(from, to));
    kept = to;
  }
}

const maskText = (text, context) => maskNamed(
  SHAPES.reduce((done, shape) => done.replace(shape, hideShape), text), context,
);

// In JSON a secret's name is a key, a list element before the secret, or a string
// beside it; all the secret holds goes, whatever its shape. A boolean or null is
// nothing anyone typed as a secret.
const SENSITIVE_FIELD = new RegExp(`${WORDS}|^${CODE}$`, 'i');
const NAME = new RegExp(`${WORDS}|^-{0,2}${CODE}[:=]?$`, 'i');
const VALUE_FIELD = new RegExp(`^(?:${VALUE})$`, 'i');
const SAFE_FIELD = new RegExp(`^${SAFE}$`);
// Two tests, each one pass over the string: its characters, then a name in it.
const isName = (value) => typeof value === 'string' && /^[\w.-]+[:=]?$/.test(value) && NAME.test(value);
const ENTITY = new RegExp(String.raw`^${DOMAINS}\.[a-z0-9_]+$`);
// Whether `before` names what the list element after it holds. In a list of entity
// ids it does not.
const namesNext = (before, next) => (isName(before) && !/^pwd$/i.test(before) && !(ENTITY.test(before) && /^[a-z_]+\.[a-z0-9_]+$/.test(next)))
  || (typeof before === 'string' && /\bbearer$/i.test(before));
const isUserFlag = (value) => typeof value === 'string' && /^(?:-[a-z]{0,8}?u|--user)$/i.test(value);
const typed = (value) => value !== null && typeof value !== 'boolean';
const isSafe = (key, value) => SAFE_FIELD.test(key) && [value].flat().every((id) => typeof id === 'number' || ID.test(id));

// What the key of a secret holds is the secret, not a name, unless the key goes on
// after the word, as `secret_name` and `credential_type` do.
const ENDS_WITH_WORD = new RegExp(`(?:${WORDS})s?$|^${CODE}$`, 'i');
const NAME_FIELD = /(?:name|key|id|field|entity)$/i;
const mayName = (key) => !ENDS_WITH_WORD.test(key) || NAME_FIELD.test(key);
// A short word alone is a name only in such a field: `"result": "pass"` is not one.
const ALONE_VALUE = new RegExp(`^${ALONE}$`, 'i');
const isNameIn = (key, value) => isName(value) && (!ALONE_VALUE.test(value) || NAME_FIELD.test(key));
// Whether any string in `value` is a secret's name.
const namesSecret = (value, key = '') => (value !== null && typeof value === 'object'
  ? Object.entries(value).some(([inner, field]) => namesSecret(field, inner)) : isNameIn(key, value));

// `named`: the arguments name a secret, so each `value` in them may be one.
function maskValue(value, named) {
  if (typeof value === 'string') return maskJson(value, named) ?? maskText(value, { named, shell: false });
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((element, i) => {
      if (i > 0 && typed(element)) {
        if (namesNext(value[i - 1], element)) return '***';
        if (isUserFlag(value[i - 1]) && typeof element === 'string' && element.includes(':')) {
          return `${maskText(element.slice(0, element.indexOf(':')), { named, shell: false })}:***`;
        }
      }
      return maskValue(element, named);
    });
  }
  const entries = Object.entries(value);
  // `"field": "password"` names what the strings beside it hold. The name itself
  // stays when it is the only one: a second may be a password like "MyPassword1".
  const names = entries.filter(([key, field]) => mayName(key) && isNameIn(key, field));
  const only = names.filter(([key]) => !VALUE_FIELD.test(key));
  const isTheName = (key) => only.length === 1 && only[0][0] === key && NAME_FIELD.test(key);
  return Object.fromEntries(entries.map(([key, field]) => {
    const secret = SENSITIVE_FIELD.test(key) || (named && VALUE_FIELD.test(key))
      || (names.length > 0 && !isTheName(key) && !isSafe(key, field));
    return [key, secret && typed(field) ? '***' : maskValue(field, named)];
  }));
}

// The text masked by its structure, or null when it is not JSON.
function maskJson(text, named) {
  if (!/^\s*[{[]/.test(text)) return null;
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  try {
    return JSON.stringify(maskValue(value, named || namesSecret(value)));
  } catch {
    // Nested too deep to be walked: nothing in it was looked at, so all of it goes.
    return '***';
  }
}

/** @param {string} text a command line, or a tool's arguments as JSON */
const maskSecrets = (text) => maskJson(text, false) ?? maskText(text, { named: false, shell: true });

module.exports = { maskSecrets };
