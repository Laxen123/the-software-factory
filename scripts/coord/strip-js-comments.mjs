// The comment/string mask the write-time lints and the frontend contrast tests share. Zero imports:
// plan 5310's generator copies it to shared/src/node/ for the frontend tests (the import arrow
// forbids them importing root scripts/), and write-lint-common.mjs re-exports it unchanged. Unlike
// strip-js.mjs's exact scanner it never tokenizes regex literals, which is what a TSX file needs: a
// JSX closing tag's `/` is not a regex opener.

// Blank out JS/TS comments and string/template literals, PRESERVING newlines
// so downstream line numbers stay correct. Handles // line comments, /* */
// block comments, '…'/"…" strings (newline-terminated, like the engine's own
// error recovery), and `…` template literals (which legitimately span lines —
// their interpolation code is blanked along with them, an accepted
// simplification). Regex literals are not tokenized (a /…scrollIntoView(…/
// regex would false-positive; none exist in the codebase and the lints are
// advisory).
//
// `blankStrings: false` (plan 2622) keeps string/template CONTENTS intact and blanks only
// the comments — for a caller that must read literal text (import specifiers) but must not
// be fooled by an example import quoted inside a comment. String state is still tracked
// either way, so a `//` inside a string is never mistaken for a comment opener; the option
// only changes what is emitted. Default `true` = the original behaviour, byte-for-byte.
export function stripJsCommentsAndStrings(src, { blankStrings = true } = {}) {
  const s = String(src);
  let out = '';
  let state = null; // null | '"' | "'" | '`' | 'line' | 'block'
  // Inside a string, emit the character itself when the caller wants contents kept;
  // otherwise a space (newlines always pass through, so line numbers never shift).
  const inString = (ch) => (blankStrings ? (ch === '\n' ? '\n' : ' ') : ch);
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (state === 'line') {
      if (ch === '\n') {
        out += '\n';
        state = null;
      } else {
        out += ' ';
      }
    } else if (state === 'block') {
      if (ch === '*' && s[i + 1] === '/') {
        out += '  ';
        i++;
        state = null;
      } else {
        out += ch === '\n' ? '\n' : ' ';
      }
    } else if (state === '"' || state === "'") {
      if (ch === '\n') {
        out += '\n';
        state = null;
      } else if (ch === '\\') {
        out += blankStrings ? '  ' : ch + (s[i + 1] ?? '');
        i++;
      } else if (ch === state) {
        out += ch;
        state = null;
      } else {
        out += inString(ch);
      }
    } else if (state === '`') {
      if (ch === '\\') {
        out += blankStrings ? '  ' : ch + (s[i + 1] ?? '');
        i++;
      } else if (ch === '`') {
        out += ch;
        state = null;
      } else {
        out += inString(ch);
      }
    } else if (ch === '/' && s[i + 1] === '/') {
      out += '  ';
      i++;
      state = 'line';
    } else if (ch === '/' && s[i + 1] === '*') {
      out += '  ';
      i++;
      state = 'block';
    } else if (ch === '"' || ch === "'" || ch === '`') {
      out += ch;
      state = ch;
    } else {
      out += ch;
    }
  }
  return out;
}
