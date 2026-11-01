// scripts/coord/env-file.mjs — the ONE dotenv-style body parser (plan 4491).
//
// A zero-import leaf on purpose: it is used by the cloud-env sync core (cloud-env-lib.mjs, which
// re-exports it) and by a project's own env loader, which may be imported from hooks and many small
// tools. Keeping it a leaf means those callers never pull the heavier coord graph (coord-config,
// coord-git) in just to parse a file.
//
// THE FORMAT, exactly:
//   - one `KEY=value` per line, optionally prefixed by `export `; KEY is a shell-style name
//     (letters, digits, underscore, not starting with a digit); anything else on a line of its
//     own is ignored;
//   - surrounding whitespace around the key, the `=` and the value is dropped, so a stray trailing
//     space or tab pasted after a token never becomes part of it;
//   - then ONE matching pair of surrounding quotes ("..." or '...') is stripped;
//   - a repeated key keeps its LAST value;
//   - COMMENTS MUST BE ON THEIR OWN LINE (`# like this`). There is deliberately no inline-comment
//     stripping: a token may legitimately contain `#`, and cutting it there would silently write a
//     truncated secret. `KEY=abc # note` therefore keeps `abc # note` as the value.

/** Parse a dotenv-style body into a {KEY: VALUE} map (format above). Never logs anything. */
export function parseEnvFile(raw) {
  const out = {};
  for (const line of String(raw ?? '').split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/);
    if (!m) continue;
    let val = m[2].trim();
    if (
      val.length >= 2 &&
      ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))
    ) {
      val = val.slice(1, -1);
    }
    out[m[1]] = val;
  }
  return out;
}
