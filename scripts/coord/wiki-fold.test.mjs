// Justification: name-paired test file for the genuinely new scripts/coord/wiki-fold.mjs module.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  splitFrontmatter,
  splitFold,
  foldPointerLine,
  foldHeadInfo,
  headReadLimit,
  pageSendCut,
  PAGE_SEND_CAP,
} from './wiki-fold.mjs';

test('splitFrontmatter owns LF/CRLF spans and tolerates closing-fence whitespace', () => {
  for (const eol of ['\n', '\r\n']) {
    const plain = `---${eol}name: x${eol}---${eol}body`;
    const spaced = `---${eol}name: x${eol}--- \t ${eol}body`;
    for (const page of [plain, spaced]) {
      const split = splitFrontmatter(page);
      assert.equal(split.frontmatter, 'name: x');
      assert.equal(split.body, 'body');
      assert.equal(split.end, page.indexOf('body'));
    }
  }
});

test('splitFold splits at the first valid marker and preserves no-fold text byte-for-byte', () => {
  assert.deepEqual(splitFold('head\n<!-- fold -->\ntail'), {
    head: 'head\n',
    tail: 'tail',
    tailBytes: 4,
  });
  assert.deepEqual(splitFold('no marker\r\nkept exactly'), {
    head: 'no marker\r\nkept exactly',
    tail: '',
    tailBytes: 0,
  });
});

test('splitFold ignores fenced markers, accepts trailing spaces, and uses the first valid marker', () => {
  const body = [
    '```md',
    '<!-- fold -->',
    '```',
    'kept',
    '<!-- fold -->   ',
    'first tail',
    '<!-- fold -->',
    'second tail',
  ].join('\n');
  const split = splitFold(body);
  assert.equal(split.head, '```md\n<!-- fold -->\n```\nkept\n');
  assert.equal(split.tail, 'first tail\n<!-- fold -->\nsecond tail');
});

test('splitFold handles tilde fences and counts multi-byte tail bytes', () => {
  const split = splitFold('~~~txt\n<!-- fold -->\n~~~\nhead\n<!-- fold -->\nå ä ö');
  assert.equal(split.head, '~~~txt\n<!-- fold -->\n~~~\nhead\n');
  assert.equal(split.tail, 'å ä ö');
  assert.equal(split.tailBytes, Buffer.byteLength('å ä ö', 'utf8'));
});

test('splitFold skips declared frontmatter, including a closing fence with trailing spaces', () => {
  const page = '---\ndescription: <!-- fold -->\n---   \nhead\n<!-- fold -->\ntail';
  assert.deepEqual(splitFold(page, { hasFrontmatter: true }), {
    head: '---\ndescription: <!-- fold -->\n---   \nhead\n',
    tail: 'tail',
    tailBytes: 4,
  });
});

test('splitFold derives its frontmatter scan offset from splitFrontmatter', () => {
  for (const eol of ['\n', '\r\n']) {
    const page = `---${eol}description: <!-- fold -->${eol}--- \t${eol}head${eol}<!-- fold -->${eol}tail`;
    const span = splitFrontmatter(page);
    const implicit = splitFold(page, { hasFrontmatter: true });
    const explicit = splitFold(page, { scanFrom: span.end });
    assert.deepEqual(implicit, explicit);
    assert.equal(implicit.tail, 'tail');
  }
});

test('splitFold treats leading thematic breaks as body when frontmatter is not declared', () => {
  const body = '---\nintro\n---\n<!-- fold -->\ntail';
  assert.deepEqual(splitFold(body), {
    head: '---\nintro\n---\n',
    tail: 'tail',
    tailBytes: 4,
  });
});

test('foldPointerLine renders the one shared fixed pointer', () => {
  assert.equal(
    foldPointerLine('wiki/entities/platforms/x.md', 12.4 * 1024),
    '… tail: 12.4 KB more on this page (Read wiki/entities/platforms/x.md for the full text)',
  );
});

test('foldHeadInfo counts file lines above the fold (frontmatter included), fence-aware', () => {
  const page = '---\nname: x\n---\nline a\nline b\n<!-- fold -->\ntail text';
  const info = foldHeadInfo(page, { hasFrontmatter: true });
  assert.equal(info.folded, true);
  assert.equal(info.headLines, 5);
  assert.equal(info.headBytes, Buffer.byteLength('---\nname: x\n---\nline a\nline b\n'));
  assert.equal(info.tailBytes, 9);
  // CRLF counts one line per terminator.
  assert.equal(foldHeadInfo('a\r\nb\r\n<!-- fold -->\r\nz').headLines, 2);
  // A fold marker inside a code fence is not a fold: the whole page is the head.
  const fenced = '```\n<!-- fold -->\n```\nbody';
  assert.deepEqual(foldHeadInfo(fenced), {
    folded: false,
    headLines: null,
    headBytes: Buffer.byteLength(fenced),
    tailBytes: 0,
  });
  // No marker, or a marker on line 1, gives no usable limit.
  assert.equal(foldHeadInfo('no fold here\n').headLines, null);
  assert.equal(foldHeadInfo('<!-- fold -->\ntail').headLines, null);
});

test('headReadLimit: ALWAYS a line limit, never past the fold, never more than 8 KB of head (F2)', () => {
  const line = `${'x'.repeat(99)}\n`;
  const fm = '---\nname: x\n---\n';
  // Unfolded 30 KB page: capped to the 8 KB head budget (frontmatter is free).
  const big = headReadLimit(`${fm}${line.repeat(300)}`, { hasFrontmatter: true });
  assert.ok(Number.isInteger(big.lines) && big.lines > 3, JSON.stringify(big));
  assert.ok(big.bytes <= PAGE_SEND_CAP && big.bytes > PAGE_SEND_CAP - 200, JSON.stringify(big));
  assert.equal(
    big.lines,
    3 + Math.floor(PAGE_SEND_CAP / 100),
    'frontmatter lines count in the limit',
  );
  // Folded small head: the limit is the fold line, exactly as foldHeadInfo reports.
  const small = `${fm}a\nb\n<!-- fold -->\n${line.repeat(300)}`;
  assert.equal(headReadLimit(small, { hasFrontmatter: true }).lines, 5);
  assert.equal(headReadLimit(small, { hasFrontmatter: true }).bytes, 4);
  // Folded but the head itself is over 8 KB: the cap wins over the fold line.
  const fat = `${line.repeat(200)}<!-- fold -->\ntail`;
  assert.equal(headReadLimit(fat).lines, Math.floor(PAGE_SEND_CAP / 100));
  // A tiny unfolded page is limited to its own line count.
  assert.equal(headReadLimit('one\ntwo\n').lines, 2);
  // A fold on line 1 still yields a usable (>= 1) limit.
  assert.equal(headReadLimit('<!-- fold -->\ntail').lines, 1);
});

// plan 6592: pageSendCut measures with the loaders' own cut (pageHead, then capHead).
test('pageSendCut: null when the whole top part is sent; frontmatter never counts', () => {
  const fm = `---\nsources:\n${'  - https://example.test/x\n'.repeat(400)}---\n`;
  const body = `# T\n\n## Current state\n\n${'y'.repeat(99)}\n`.repeat(1);
  assert.equal(pageSendCut(`${fm}${body}<!-- fold -->\n${'t'.repeat(20000)}\n`), null);
});

test('pageSendCut: names the section cut partway and the ones never sent', () => {
  const line = `${'y'.repeat(99)}\n`;
  const page = `---\na: 1\n---\n# T\n\n## A\n\n${line.repeat(90)}\n## B\n\n${line}\n## C\n\n${line}`;
  const cut = pageSendCut(page);
  assert.equal(cut.cutInside, 'A');
  assert.deepEqual(cut.neverSent, ['B', 'C']);
  assert.ok(cut.sentBytes <= PAGE_SEND_CAP && cut.headBytes > PAGE_SEND_CAP);
});

test('pageSendCut: a cut above the first heading is the empty string; a cut on blanks only is null', () => {
  const line = `${'y'.repeat(99)}\n`;
  const lead = pageSendCut(`---\na: 1\n---\n# T\n${line.repeat(90)}\n## A\n\n${line}`);
  assert.equal(lead.cutInside, '');
  assert.deepEqual(lead.neverSent, ['A']);
  // Section A fills the cap exactly to its last line; only blank lines sit before B.
  const used = Buffer.byteLength(`# T\n\n## A\n\n`, 'utf8');
  const n = Math.floor((PAGE_SEND_CAP - used) / 100);
  const filler = PAGE_SEND_CAP - used - n * 100;
  const page = `# T\n\n## A\n\n${line.repeat(n)}${'w'.repeat(Math.max(0, filler - 1))}\n\n\n## B\n\n${line}`;
  const clean = pageSendCut(`---\na: 1\n---\n${page}`);
  assert.equal(clean.cutInside, null);
  assert.deepEqual(clean.neverSent, ['B']);
});
