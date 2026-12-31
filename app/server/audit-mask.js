'use strict';

// What is kept out of the audit log: the secrets a command or a tool's arguments
// were typed with. The one definition, used by the prompt server's relay and by
// the console hooks through rootfs/usr/local/lib/audit-mask.sh. Mask first, cut
// to length afterwards: a cut can leave the start of a secret that nothing here
// recognises any more.
//
// A pattern only finds WHERE a secret starts; how far it goes is read by
// `valueEnd`, one pass over the characters, which takes too much rather than too
// little. The limit: a secret is known by the name or the shape around it (an
// Authorization or Bearer value; a key, flag or parameter named like token,
// password, secret or api key; the key of an alarm or lock code; credentials in
// a URL or in `curl -u`; a JWT). One passed with none of those, such as a bare
// positional argument, is not recognised and is logged as typed.

const WORDS = 'token|passwd|password|secret|api[_-]?key';
// The keys of an alarm or lock code (not `code_slot`, which is a position).
const CODE = '(?:user_?code|pin_?code|passcode|code|pin)';
// A whole word that holds one of WORDS. It is looked through once, from its
// start, so a long run of word characters costs no more than its length.
const NAMED = `(?:(?=[\\w-]*?(?:${WORDS}))[\\w-]+|${CODE}(?![\\w-]))`;
// Between a flag and its value: spaces, or a continued line, as typed or as JSON
// writes it.
const GAP = String.raw`(?:\s|\\+[nrt]|\\+(?=\s))+`;

// Where a value starts. `key` is the quote that closed a quoted name.
const MARKERS = [
  // name=value, name: value, "name": "value", ?name=value
  { find: String.raw`(?<![\w-])${NAMED}(?<key>\\*["'])?\s*[:=]\s*` },
  // --name value; a value may start with one dash, two begin the next flag
  { find: String.raw`(?<![\w-])--?${NAMED}${GAP}(?!--)` },
  // Authorization, whatever the scheme
  { find: String.raw`authorization(?<key>\\*["'])?\s*[:=]\s*(?:(?:bearer|basic|token|apikey|digest)\s+)?`, header: true },
  { find: String.raw`\bbearer\s+` },
  // `-u`, also bundled (`-su`) or attached (`-uname:pass`), and `--user`
  { find: String.raw`(?:\s|\\n)(?:-[A-Za-z]{0,8}?u|--user(?![\w-]))=?(?:${GAP})?`, userPassword: true },
].map((marker) => ({ ...marker, find: new RegExp(marker.find, 'gi') }));

const SPACE = /\s/;
const ENDS = /[\s;&|<>)]/;
const NEXT_PAIR = /^,(?:[A-Za-z_][\w.-]*=|\s*\\*["'])/;

// Past the closing quote of the string that opens at `at`, or the end of text.
function quotedEnd(text, at, quote, escapes) {
  for (let i = at + 1; i < text.length; i += 1) {
    if (escapes && text[i] === '\\') i += 1;
    else if (text[i] === quote) return i + 1;
  }
  return text.length;
}

// A quote closes whatever surrounds the value when nothing is joined onto it.
const closes = (text, i) => i + 1 >= text.length || /[\s;&|<>),}\]"']/.test(text[i + 1]);

// Where the value that starts at `at` ends: a string in escaped quotes, or a
// shell word of bare text, escapes and quoted parts.
function valueEnd(text, at) {
  const escaped = /\\+"/y;
  escaped.lastIndex = at;
  if (escaped.test(text)) {
    // The next quote with a backslash before it; looked for quote by quote, as
    // a pattern would go through a long run of backslashes once from each.
    let close = text.indexOf('"', escaped.lastIndex);
    while (close >= 0 && text[close - 1] !== '\\') close = text.indexOf('"', close + 1);
    return close < 0 ? text.length : close + 1;
  }
  let i = at;
  while (i < text.length) {
    const c = text[i];
    if (c === '\\') i += 2;
    else if (c === '$' && text[i + 1] === "'") i = quotedEnd(text, i + 1, "'", true);
    else if (c === '"' || c === "'") {
      if (i > at && closes(text, i)) break;
      i = quotedEnd(text, i, c, c === '"');
    } else if (ENDS.test(c)) break;
    else if ((c === '}' || c === ']') && closes(text, i)) break;
    else if (c === ',' && NEXT_PAIR.test(text.slice(i, i + 64))) break;
    else i += 1;
  }
  return Math.min(i, text.length);
}

const NEXT_PARAMETER = /&[\w.-]+=/y;

// The end of a value written inside a quoted word, `'name=a b'`: that quote, or,
// in a query (`name=`), the `&` before the next parameter.
function insideEnd(text, at, quote, query) {
  for (let i = at; i < text.length; i += 1) {
    if (quote === '"' && text[i] === '\\') i += 1;
    else if (text[i] === quote || text[i] === '\n') return i;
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

// Which quote a position stands inside, as a shell reads the text. Asked for
// positions in rising order, so the text is gone through once.
function quoteState(text) {
  let at = 0;
  let quote = '';
  return (index) => {
    for (; at < index; at += 1) {
      const c = text[at];
      if (c === '\\' && quote !== "'") at += 1;
      else if (quote) quote = c === quote ? '' : quote;
      else if (c === '"' || c === "'") quote = c;
    }
    return quote;
  };
}

function maskAt(text, { find, header, userPassword }) {
  let out = '';
  let kept = 0;
  const quoteAt = quoteState(text);
  find.lastIndex = 0;
  for (let m = find.exec(text); m; m = find.exec(text)) {
    let from = find.lastIndex;
    const quote = m.groups?.key ? '' : quoteAt(m.index);
    const assigned = header || /[:=]\s*$/.test(m[0]);
    let to;
    if (userPassword) {
      to = valueEnd(text, from);
      const colon = text.slice(from, to).indexOf(':');
      if (colon < 0) {
        // Nothing to hide in this word, and no flag inside it is looked at again.
        find.lastIndex = Math.max(to, find.lastIndex);
        continue;
      }
      from += colon + 1;
      // `-u "name:pass word"`: the value runs to the quote that opened the pair,
      // and further when something is joined onto it.
      const opening = text[find.lastIndex];
      if (opening === '"' || opening === "'") {
        const end = quotedEnd(text, find.lastIndex, opening, opening === '"');
        if (to <= end) to = text[end - 1] === opening ? end - 1 : end;
      }
    } else if (quote && assigned && !/^["'\\]/.test(text.slice(from, from + 1))) {
      to = insideEnd(text, from, quote, !header && m[0].endsWith('='));
    } else {
      to = valueEnd(text, from);
    }
    if (to <= from || SPACE.test(text[from])) continue;
    out += text.slice(kept, from) + hidden(text.slice(from, to));
    kept = to;
    find.lastIndex = to;
  }
  return out + text.slice(kept);
}

const SHAPES = [
  // To the last `@` of the address: a password may hold one itself.
  [/(\/\/[^/\s:@"']*:)[^/\s"'?#]+(?=@)/g, '$1***'],
  // A token standing alone as the user of a URL; a short one is a user name.
  [/(\/\/)[^/\s:"'?#]{16,}(?=@)/g, '$1***'],
  [/(?<![\w-])eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '***'],
];

const maskText = (text) => SHAPES.reduce(
  (out, [shape, with_]) => out.replace(shape, with_),
  MARKERS.reduce(maskAt, text),
);

// In arguments that are JSON a secret's name is a key, and all it holds goes,
// whatever its shape. A boolean or null is nothing anyone typed as a secret.
const SENSITIVE_NAME = new RegExp(`${WORDS}|authorization|^${CODE}$`, 'i');
const maskEntry = (key, value) => {
  if (SENSITIVE_NAME.test(key) && value !== null && typeof value !== 'boolean') return '***';
  return typeof value === 'string' ? maskText(value) : value;
};

/** @param {string} text a command line, or a tool's arguments as JSON */
function maskSecrets(text) {
  if (/^\s*[{[]/.test(text)) {
    try {
      return JSON.stringify(JSON.parse(text, maskEntry));
    } catch { /* not JSON after all: the text rules */ }
  }
  return maskText(text);
}

module.exports = { maskSecrets };
