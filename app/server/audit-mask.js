'use strict';

// What is kept out of the audit log: the secrets a command or a tool's arguments
// were typed with. The one definition, used by the prompt server's relay and by
// the console hooks through rootfs/usr/local/lib/audit-mask.sh. Mask first, cut
// to length afterwards: a cut can leave the start of a secret that nothing here
// recognises any more.
//
// A pattern only finds WHERE a secret starts; how far it goes is read by
// `valueEnds`, over the characters. Text is not always the shell command it looks
// like, and a quote in it is not always quoting; where it can be read in more
// than one way, every reading is masked, so too much goes rather than too little.
// The limit: a secret is known by the name or the shape around it (an
// Authorization or Bearer value; a key, flag or parameter named like token,
// password, secret or api key, or the element or `value` field beside such a
// name; the key of an alarm or lock code; credentials in a URL or in `curl -u`; a
// JWT). One passed with none of those, such as a bare positional argument, is not
// recognised and is logged as typed.

const WORDS = 'token|passwd|password|secret|api[_-]?key';
// The keys of an alarm or lock code (not `code_slot`, which is a position).
const CODE = '(?:user_?code|pin_?code|passcode|code|pin)';
// A whole word that holds one of WORDS. It is looked through once, from its
// start, so a long run of word characters costs no more than its length.
const NAMED = `(?:(?=[\\w-]*?(?:${WORDS}))[\\w-]+|${CODE}(?![\\w-]))`;
// The field that holds what a name beside it stands for.
const VALUE = '(?:new_)?(?:values?|val|contents?|text|default)';
// A flag that takes `name:password`, also bundled, as in `-su`.
const USER = '(?:-[A-Za-z]{0,8}?u|--user(?![\\w-]))';
// Between a flag and its value: spaces, or a continued line, as typed or as JSON
// writes it.
const GAP = String.raw`(?:\s|\\+[nrt]|\\+(?=\s))+`;
const QUOTE = String.raw`\\*["']`;
const COMMA = String.raw`\s*,\s*`;
const ASSIGN = String.raw`\s*(?:=>|[:=])\s*`;

/**
 * @typedef {{ find: RegExp, labelled?: boolean, header?: boolean, scheme?: boolean, userPassword?: boolean }} Marker
 */

// Where a value starts. `key` is the quote that closed a quoted name.
const MARKERS = [
  // name=value, name: value, "name": "value", ?name=value, "name" => "value"
  { find: String.raw`(?<![\w-])${NAMED}(?<key>${QUOTE})?${ASSIGN}` },
  // --name value, also as elements of a list; a value may start with one dash,
  // two begin the next flag
  { find: String.raw`(?<![\w-])--?${NAMED}(?:${COMMA}|${GAP})(?:-\s+)?(?!--)` },
  // "--name" "value"
  { find: String.raw`(?<=["'])--?${NAMED}(?<key>${QUOTE})${GAP}(?!--)` },
  // "name", "value", and no "name", "key": "value"
  {
    find: String.raw`(?<=["'])(?:--?)?(?:${NAMED}|authorization|bearer)[:=]?(?<key>${QUOTE})${COMMA}`
      + String.raw`(?!--|(?<quote>${QUOTE})[\w.-]+\k<quote>\s*:)`,
  },
  // "name": "token", "value": "..."
  { find: String.raw`(?<![\w-])${VALUE}(?<key>${QUOTE})?${ASSIGN}`, labelled: true },
  // Authorization, whatever the scheme
  { find: String.raw`authorization(?<key>${QUOTE})?${ASSIGN}(?:(?:bearer|basic|token|apikey|digest)\s+)?`, header: true },
  { find: String.raw`\bbearer\s+`, scheme: true },
  // `-u name:pass`, also attached (`-uname:pass`), and `--user`
  { find: String.raw`(?:^|[\s"']|\\n)${USER}=?(?:${GAP})?`, userPassword: true },
  { find: String.raw`(?<=["'])${USER}(?<key>${QUOTE})(?:${COMMA}|${GAP})`, userPassword: true },
].map((marker) => ({ ...marker, find: new RegExp(marker.find, 'gi') }));

// A secret's name given as a value, `"name": "token"`, `name=token` or in a list.
const LABEL = new RegExp(
  String.raw`(?:[:=,[]\s*|\s-\s+)(?:${QUOTE})?(?:[\w.-]*(?:${WORDS})[\w.-]*|authorization|${CODE})(?![\w.-])`, 'i',
);

const SPACE = /\s/;
const ENDS = /[\s;&|<>)]/;
const NEXT_PAIR = /^,(?:[A-Za-z_][\w.-]*=|\s*\\*["'])/;

// Past the closing quote of the string that opens at `at`, or the end of text.
// `literal`: a program's string, where no quote behind a backslash closes, as the
// backslashes may be escaped for the shell around it.
function quotedEnd(text, at, quote, escapes, literal = false) {
  for (let i = at + 1; i < text.length; i += 1) {
    if (quote === '"' && !literal) i = substitutionEnd(text, i);
    if (escapes && !literal && text[i] === '\\') i += 1;
    else if (text[i] === quote && !(literal && text[i - 1] === '\\')) return i + 1;
  }
  return text.length;
}

// Whether nothing is joined onto the quote at `i`, so that the word ends there.
const endsWord = (text, i) => i + 1 >= text.length || /[\s;&|<>),}\]]/.test(text[i + 1]);
// The same where the quote may itself stand inside another one.
const closes = (text, i) => endsWord(text, i) || /["']/.test(text[i + 1]);

/** @type {Set<string>} */
const NO_QUOTES = new Set();
const ESCAPED_QUOTE = /(\\+)(["'])/y;

// Past the string that opens with an escaped quote at `at`, or `at` if none
// does. It closes at the same quote behind as many backslashes: behind more, the
// quote is one of its own characters. One in `except` does not open.
function escapedEnd(text, at, except = NO_QUOTES) {
  ESCAPED_QUOTE.lastIndex = at;
  const open = ESCAPED_QUOTE.exec(text);
  if (!open || except.has(open[0])) return at;
  const [, { length: depth }, quote] = open;
  let run = 0;
  for (let i = ESCAPED_QUOTE.lastIndex; i < text.length; i += 1) {
    if (text[i] === '\\') run += 1;
    else if (text[i] === quote && run === depth) return i + 1;
    else run = 0;
  }
  return text.length;
}

const TOKENS = /(?<!\\)(\\*)(["'])|[[\]{}()]/g;

// Past the bracket that closes the one at `at`, where `ends` says which quotes
// end the string that `open` began.
function balancedEnd(text, at, ends) {
  let depth = 0;
  let string = '';
  TOKENS.lastIndex = at;
  for (let m = TOKENS.exec(text); m; m = TOKENS.exec(text)) {
    if (string) string = m[2] === string.slice(-1) && ends(m[0].length, string.length) ? '' : string;
    else if (m[2]) [string] = m;
    else depth += /[[{(]/.test(m[0]) ? 1 : -1;
    if (depth === 0) return TOKENS.lastIndex;
  }
  return text.length;
}

// Past the list or object that opens at `at`, or `at` if none does. A bracket in
// a string is one of its characters. The string ends at the quote it opened with,
// or also at one behind escaped backslashes, `"a\\"`; the further reading counts.
function bracketEnd(text, at) {
  if (!/[[{(]/.test(text[at] ?? '')) return at;
  return Math.max(
    balancedEnd(text, at, (length, open) => length === open),
    balancedEnd(text, at, (length, open) => (length - open) % (2 * open) === 0),
  );
}

const PAIRS = { '(': ')', '{': '}' };

// Past the bracket that closes the one at `at`, as a shell reads a command: what
// is open is kept in a list, for quotes and commands stand inside each other.
function commandEnd(text, at) {
  const open = [PAIRS[text[at]]];
  for (let i = at + 1; i < text.length; i += 1) {
    const c = text[i];
    const top = open[open.length - 1];
    if (c === '\\') i += 1;
    else if (c === top) {
      open.pop();
      if (open.length === 0) return i + 1;
    } else if (c === '$' && PAIRS[text[i + 1]]) {
      i += 1;
      open.push(PAIRS[text[i]]);
    } else if (top !== '"') {
      if (c === "'") i = quotedEnd(text, i, "'", text[i - 1] === '$') - 1;
      else if (c === '"') open.push(c);
      else if (c === '(' && top === ')') open.push(top);
    }
  }
  return text.length;
}

// Past the command or parameter a shell puts in place of `$(...)`, `${...}` or
// `...` at `i`, or `i` if there is none. In a `case` a parenthesis has no pair.
function substitutionEnd(text, i) {
  if (text[i] === '`') return quotedEnd(text, i, '`', true);
  if (text[i] !== '$' || !/[({]/.test(text[i + 1] ?? '')) return i;
  const end = Math.max(commandEnd(text, i + 1), bracketEnd(text, i + 1));
  return /\bcase\b/.test(text.slice(i, end)) ? text.length : end;
}

// Where the value that starts at `at` ends: a shell word of bare text, escapes
// and quoted parts. `outer` is the quote the value stands inside, '' for none and
// null when that is not known; `literal` reads '...' as a program does, with
// escapes, and not as a shell. `open` holds the escaped quotes the value stands
// inside; any other one in the word opens a string of a command nested in it. With
// null an escaped quote is a character of its own, as it is to a shell.
function valueEnd(text, at, outer, open, literal = false) {
  let i = open ? escapedEnd(text, at) : at;
  if (i > at && endsWord(text, i - 1)) return i;
  while (i < text.length) {
    const substituted = substitutionEnd(text, i);
    if (substituted > i) {
      i = substituted;
      continue;
    }
    const c = text[i];
    if (c === '\\') {
      const nested = outer === '' || !open ? i : escapedEnd(text, i, open);
      if (nested > i) {
        i = nested;
        continue;
      }
      // Inside another quote each backslash may be written as several.
      while (outer !== '' && text[i + 1] === '\\') i += 1;
      i += 2;
    } else if (c === '$' && text[i + 1] === "'") i = quotedEnd(text, i + 1, "'", true);
    else if (c === '"' || c === "'") {
      if (i > at && (outer === null ? closes(text, i) : outer === c && endsWord(text, i))) break;
      i = quotedEnd(text, i, c, c === '"', literal);
    } else if (ENDS.test(c)) break;
    else if ((c === '}' || c === ']') && closes(text, i)) break;
    else if (c === ',' && NEXT_PAIR.test(text.slice(i, i + 64))) break;
    else i += 1;
  }
  return Math.min(i, text.length);
}

// Where the value ends for the command nested in the "..." around it, which is
// read with a level of escapes taken off, or with two. The text is taken in
// growing pieces, so the cost is that of the value and not of all that follows.
function nestedEnd(text, from, levels = 2) {
  for (let size = 256; ; size *= 4) {
    const stop = Math.min(text.length, from + size);
    const places = [];
    let plain = '';
    let i = from;
    for (; i < stop && text[i] !== '"'; i += 1) {
      if (text[i] === '\\' && /[\\"$`]/.test(text[i + 1] ?? '')) i += 1;
      plain += text[i];
      places.push(i);
    }
    const end = Math.max(
      valueEnd(plain, 0, '', NO_QUOTES),
      levels > 1 ? nestedEnd(plain, 0, levels - 1) : 0,
    );
    if (end < plain.length) return end > 0 ? places[end - 1] + 1 : from;
    if (i < stop || stop === text.length) return Math.min(i, text.length);
  }
}

const NEXT_PARAMETER = /&[\w.-]+=/y;

// The end of a value written inside a quoted word, `'name=a b'`: that quote, or,
// in a query (`name=`), the `&` before the next parameter. What is joined onto
// the quote, as in `'it'\''s'`, belongs to the word.
function insideEnd(text, at, quote, query) {
  const close = quote.slice(-1);
  for (let i = at; i < text.length; i += 1) {
    if (quote === '"') i = substitutionEnd(text, i);
    if (quote !== "'" && text[i] === '\\') i += 1;
    else if (text[i] === close) return endsWord(text, i) ? i : valueEnd(text, i + 1, '', NO_QUOTES);
    else if (query && text[i] === '&') {
      NEXT_PARAMETER.lastIndex = i;
      if (NEXT_PARAMETER.test(text)) return i;
    }
  }
  return text.length;
}

function hidden(value) {
  const open = /^(\$?)(\\*["'])/.exec(value);
  if (!open) return '***';
  const [opening, , quote] = open;
  return `${opening}***${value.length > opening.length && value.endsWith(quote) ? quote : ''}`;
}

// Which quote a position stands inside, as a shell reads the text: ', ", $' or
// none; null from the first place where a quote may not be quoting (a comment
// whose end is not seen, a here-document, an apostrophe in a word). Asked for
// positions in rising order, so the text is gone through once.
function quoteState(text) {
  let at = 0;
  let quote = '';
  let comment = 0;
  // For each `$(` inside "..." that is open: the parentheses open in it.
  const commands = [];
  return (index) => {
    // Inside a comment already passed: its quotes are plain text.
    if (index < comment) return null;
    for (; quote !== null && at < index; at += 1) {
      const c = text[at];
      const next = text[at + 1] ?? '';
      if (c === '\\' && quote !== "'") at += 1;
      else if (quote === '"' && c === '$' && next === '(') {
        commands.push(0);
        quote = '';
        at += 1;
      } else if (quote === '"' && (c === '`' || (c === '$' && next === '{' && !/^\{\w*\}/.test(text.slice(at + 1, at + 80))))) quote = null;
      else if (quote) quote = c === quote.slice(-1) ? '' : quote;
      else if (c === '#' && (at === 0 || /[\s;&|()]/.test(text[at - 1]))) {
        const line = text.indexOf('\n', at);
        const end = line < 0 ? text.length : line;
        if (line < 0 && /["']/.test(text.slice(at))) quote = null;
        else {
          at = end;
          comment = end;
        }
      } else if (c === '<' && next === '<') quote = null;
      else if (c === "'" && /\w/.test(text[at - 1] ?? '') && /\w/.test(next)) quote = null;
      else if (c === '"' || c === "'") quote = text[at - 1] === '$' && c === "'" ? "$'" : c;
      else if (commands.length > 0 && c === 'c' && text.startsWith('case', at)) quote = null;
      else if (c === '(' && commands.length > 0) commands[commands.length - 1] += 1;
      else if (c === ')' && commands.length > 0) {
        if (commands.at(-1) > 0) commands[commands.length - 1] -= 1;
        else {
          commands.pop();
          quote = '"';
        }
      }
    }
    return index < comment ? null : quote;
  };
}

// The escaped quotes a position stands inside; asked for as `quoteState` is.
function escapedState(text) {
  const tokens = /(?<!\\)\\+["']/g;
  /** @type {Set<string>} */
  const open = new Set();
  let next = tokens.exec(text);
  return (index) => {
    for (; next && next.index < index; next = tokens.exec(text)) {
      if (!open.delete(next[0])) open.add(next[0]);
    }
    return open;
  };
}

// The character that closes what `quoteState` names.
const outerOf = (quote) => quote && quote.slice(-1);

const NESTED_QUOTE = /'\\''/;

// The furthest end of a value read as a shell word.
function wordEnd(text, from, { quote, open, key }) {
  const outer = outerOf(quote);
  const ends = [valueEnd(text, from, outer, open)];
  if (quote === null) ends.push(valueEnd(text, from, '', open));
  if (!quote) ends.push(valueEnd(text, from, '', null));
  if (key) ends.push(valueEnd(text, from, outer, open, true));
  if (outer !== '') ends.push(nestedEnd(text, from));
  const end = Math.max(...ends);
  // `'\''` is a quote of a command nested in '...': the value may hold blanks and
  // more such quotes, so all of the outer word goes.
  const nested = outer !== '' && NESTED_QUOTE.test(text.slice(from, end + 4));
  return nested ? Math.max(end, insideEnd(text, from, "'", false)) : end;
}

// How far the value a marker found at `from` may go: the furthest of its readings.
function valueEnds(text, from, { found, quote, opened, open, key, header }) {
  const ends = [bracketEnd(text, from)];
  const assigned = header || /[:=]>?\s*$/.test(found);
  const bare = !/["'\\]/.test(text[from] ?? '');
  const around = quote === null ? opened : [quote].filter(Boolean);
  const inside = !key && assigned ? around : [];
  for (const q of inside) ends.push(insideEnd(text, from, q, !header && found.endsWith('=')));
  if (inside.length === 0 || quote === null || !bare) ends.push(wordEnd(text, from, { quote, open, key }));
  return Math.max(...ends);
}

// The spans a marker finds, `[from, to]`. The search goes on from the start of a
// value, not from its end: a reading that went too far may have ended inside the
// next one.
/** @param {string} text @param {Marker} marker @returns {[number, number][]} */
function spansOf(text, { find, header, scheme, userPassword }) {
  /** @type {[number, number][]} */
  const spans = [];
  const quoteAt = quoteState(text);
  const escapedAt = escapedState(text);
  const first = ["'", '"'].map((q) => text.indexOf(q));
  // Readings overlap little in real text. Where they do not, all the rest goes.
  let budget = 16 * text.length + 4096;
  find.lastIndex = 0;
  for (let m = find.exec(text); m; m = find.exec(text)) {
    const start = find.lastIndex;
    let from = start;
    const quote = quoteAt(start);
    const open = escapedAt(start);
    const key = m.groups?.key;
    let to;
    if (userPassword) {
      to = wordEnd(text, from, { quote, open, key });
      const colon = text.slice(from, to).indexOf(':');
      if (colon < 0) {
        // Nothing to hide in this word.
        budget -= to - start;
        if (budget >= 0) continue;
      }
      from += colon + 1;
      // `-u "name:pass word"`: the value runs to the quote that opened the pair,
      // and further when something is joined onto it.
      const opening = text[start];
      if (opening === '"' || opening === "'") {
        const end = quotedEnd(text, start, opening, opening === '"');
        if (to <= end) to = text[end - 1] === opening ? end - 1 : end;
      }
      // `"-uname:pass word"`: the flag and its value are one quoted word.
      const around = /^["']/.exec(m[0]);
      if (around) to = Math.max(to, insideEnd(text, from, text[m.index - 1] === '$' ? "$'" : around[0], false));
    } else if (scheme && text[start] === text[m.index - 1] && /["']/.test(text[start])) {
      // `'Bearer ' + token`: what follows is a program's, not a shell word.
      to = valueEnd(text, from, null, open);
    } else {
      const opened = [
        ...(first[0] >= 0 && first[0] < m.index ? ["'", "$'"] : []),
        ...(first[1] >= 0 && first[1] < m.index ? ['"'] : []),
      ];
      to = valueEnds(text, from, { found: m[0], quote, opened, open, key, header });
    }
    budget -= to - start;
    if (budget < 0) to = text.length;
    if (to <= from || (!userPassword && SPACE.test(text[from]))) continue;
    spans.push([from, to]);
    if (to >= text.length) break;
  }
  return spans;
}

/** @type {[RegExp, string][]} */
const SHAPES = [
  // To the last `@` of the address: a password may hold one itself.
  [/(\/\/[^/\s:@"']*:)[^/\s"'?#]+(?=@)/g, '$1***'],
  // A token standing alone as the user of a URL; a short one is a user name.
  [/(\/\/)[^/\s:"'?#]{16,}(?=@)/g, '$1***'],
  [/(?<![\w-])eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '***'],
];

function maskText(text, named) {
  const labelled = named || LABEL.test(text);
  const spans = MARKERS
    .filter((marker) => labelled || !marker.labelled)
    .flatMap((marker) => spansOf(text, marker))
    .sort((a, b) => a[0] - b[0]);
  let out = '';
  let kept = 0;
  for (let i = 0; i < spans.length;) {
    const [from, end] = spans[i];
    let to = end;
    for (i += 1; i < spans.length && spans[i][0] < to; i += 1) to = Math.max(to, spans[i][1]);
    out += text.slice(kept, from) + hidden(text.slice(from, to));
    kept = to;
  }
  return SHAPES.reduce((done, [shape, with_]) => done.replace(shape, with_), out + text.slice(kept));
}

// In arguments that are JSON a secret's name is a key, a list element before the
// secret, or, for a `value`, any string of theirs; all the secret holds goes,
// whatever its shape. A boolean or null is nothing anyone typed as a secret.
const SENSITIVE_NAME = new RegExp(`${WORDS}|authorization|^${CODE}$`, 'i');
const NAME = new RegExp(`${WORDS}|^-{0,2}(?:authorization|${CODE})[:=]?$`, 'i');
// Two tests, each one pass over the string: its characters, then a name in it.
const isNameElement = (text) => (/^[\w-]+[:=]?$/.test(text) && NAME.test(text)) || /\bbearer$/i.test(text);
const isNameLabel = (text) => /^[\w.-]+$/.test(text) && NAME.test(text);
// One argument that holds both, `--name=value`, `Name: value` or `-uname:pass`.
const WHOLE_ARGUMENT = new RegExp(
  String.raw`^(?:(?:--?)?(?:${NAMED}|authorization)\s*[:=]\s*|${USER}=?[^:]*:)(?=[^])`, 'i',
);
const WHOLE_HEADER = new RegExp(String.raw`^(?:${NAMED}|authorization)\s*:\s*(?=[^])`, 'i');
const USER_ELEMENT = new RegExp(`^${USER}$`, 'i');
const VALUE_FIELD = new RegExp(`^${VALUE}$`, 'i');

const typed = (value) => value !== null && typeof value !== 'boolean';

// Whether any string in `value` is a secret's name.
function namesSecret(value) {
  if (typeof value === 'string') return isNameLabel(value);
  return value !== null && typeof value === 'object' && Object.values(value).some(namesSecret);
}

function maskElement(value, before, named) {
  if (typeof before === 'string' && typed(value)) {
    if (isNameElement(before)) return '***';
    if (USER_ELEMENT.test(before) && typeof value === 'string' && value.includes(':')) {
      return `${maskText(value.slice(0, value.indexOf(':')), named)}:***`;
    }
  }
  const whole = typeof value === 'string' && WHOLE_ARGUMENT.exec(value);
  return whole ? `${maskText(whole[0], named)}***` : maskValue(value, named);
}

// `named`: the arguments name a secret, so each `value` in them may be one.
function maskValue(value, named) {
  if (typeof value === 'string') {
    const header = WHOLE_HEADER.exec(value);
    return header ? `${header[0]}***` : maskIn(value, named);
  }
  if (Array.isArray(value)) return value.map((element, i) => maskElement(element, value[i - 1], named));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, field]) => {
    const secret = SENSITIVE_NAME.test(key) || (named && VALUE_FIELD.test(key));
    return [key, secret && typed(field) ? '***' : maskValue(field, named)];
  }));
}

function maskIn(text, named) {
  if (/^\s*[{[]/.test(text)) {
    try {
      const value = JSON.parse(text);
      return JSON.stringify(maskValue(value, named || namesSecret(value)));
    } catch { /* not JSON after all: the text rules */ }
  }
  return maskText(text, named);
}

/** @param {string} text a command line, or a tool's arguments as JSON */
const maskSecrets = (text) => maskIn(text, false);

module.exports = { maskSecrets };
