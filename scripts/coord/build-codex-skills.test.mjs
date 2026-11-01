// New paired test file: build-codex-skills.mjs is a new generation module.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';
import {
  GENERATED_MARKER,
  REPO_ROOT,
  renderEntrypoints,
  syncCodexSkills,
} from './build-codex-skills.mjs';

const mkdtemp = trackedMkdtempSync();
const manifest = [{ name: 'pickup-plan', source: 'coord/skills/pickup-plan/SKILL.md' }];
function fixture() {
  const root = mkdtemp(join(tmpdir(), 'codex-skills-'));
  const source = join(root, manifest[0].source);
  mkdirSync(dirname(source), { recursive: true });
  writeFileSync(
    source,
    '---\nname: pickup-plan\ndescription: Claim and execute an existing plan.\n---\n\nAuthoritative procedure sentinel.\n',
  );
  writeFileSync(join(root, 'coord/skills/codex-runtime.md'), '# Runtime\n');
  writeFileSync(join(root, 'coord/skills/grok-runtime.md'), '# Grok runtime\n');
  return { root, source, target: join(root, '.agents/skills/pickup-plan/SKILL.md') };
}

test('portable entrypoints resolve the live canonical source and runtime without copying procedure', () => {
  const { root, source, target } = fixture();
  assert.equal(syncCodexSkills(root, { manifest }).written, 1);
  const entry = readFileSync(target, 'utf8');
  assert.ok(!entry.includes('Authoritative procedure sentinel'));
  for (const match of entry.matchAll(/\]\(([^)]+)\)/g)) {
    const linked = resolve(dirname(target), match[1]);
    assert.ok(existsSync(linked), `broken relative link: ${match[1]}`);
  }
  assert.match(
    readFileSync(resolve(dirname(target), '../../../coord/skills/pickup-plan/SKILL.md'), 'utf8'),
    /Authoritative procedure sentinel/,
  );
  writeFileSync(source, readFileSync(source, 'utf8') + '\nNew live procedure.\n');
  assert.equal(syncCodexSkills(root, { manifest, check: true }).count, 1);
  assert.match(readFileSync(source, 'utf8'), /New live procedure/);
  assert.equal(readFileSync(target, 'utf8'), entry);
  assert.equal(syncCodexSkills(root, { manifest }).written, 0);
});

test('metadata changes, missing entries and modified entries fail check without changing files', () => {
  const { root, source, target } = fixture();
  assert.throws(() => syncCodexSkills(root, { manifest, check: true }), /missing or modified/);
  assert.equal(existsSync(target), false);
  syncCodexSkills(root, { manifest });
  const before = readFileSync(target, 'utf8');
  writeFileSync(
    source,
    readFileSync(source, 'utf8').replace('Claim and execute', 'Safely claim and execute'),
  );
  assert.throws(() => syncCodexSkills(root, { manifest, check: true }), /missing or modified/);
  assert.equal(readFileSync(target, 'utf8'), before);
  syncCodexSkills(root, { manifest });
  writeFileSync(target, readFileSync(target, 'utf8') + 'Manual drift\n');
  assert.throws(() => syncCodexSkills(root, { manifest, check: true }), /missing or modified/);
  syncCodexSkills(root, { manifest });
  unlinkSync(target);
  assert.throws(() => syncCodexSkills(root, { manifest, check: true }), /missing or modified/);
});

test('stale generated files are pruned while unmanaged skills and sibling assets survive', () => {
  const { root } = fixture();
  syncCodexSkills(root, { manifest });
  const staleDir = join(root, '.agents/skills/retired');
  const userDir = join(root, '.agents/skills/personal');
  mkdirSync(staleDir);
  mkdirSync(userDir);
  writeFileSync(
    join(staleDir, 'SKILL.md'),
    readFileSync(join(root, '.agents/skills/pickup-plan/SKILL.md'), 'utf8').replaceAll(
      'pickup-plan',
      'retired',
    ),
  );
  writeFileSync(join(staleDir, 'keep.txt'), 'user asset');
  writeFileSync(join(userDir, 'SKILL.md'), 'user skill');
  assert.throws(() => syncCodexSkills(root, { manifest, check: true }), /stale generated entry/);
  assert.equal(syncCodexSkills(root, { manifest }).removed, 1);
  assert.equal(existsSync(join(staleDir, 'SKILL.md')), false);
  assert.equal(readFileSync(join(staleDir, 'keep.txt'), 'utf8'), 'user asset');
  assert.equal(readFileSync(join(userDir, 'SKILL.md'), 'utf8'), 'user skill');
});

test('an unmanaged collision refuses the entire operation before writing other entries', () => {
  const { root, target } = fixture();
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, 'my own skill');
  assert.throws(() => syncCodexSkills(root, { manifest }), /unmanaged skill/);
  assert.equal(readFileSync(target, 'utf8'), 'my own skill');
});

test('quoting the generated marker does not grant ownership of user skill files', () => {
  const { root, target } = fixture();
  mkdirSync(dirname(target), { recursive: true });
  const userText = '# Personal skill\n\nExample marker:\n' + GENERATED_MARKER + '\n';
  writeFileSync(target, userText);
  assert.throws(() => syncCodexSkills(root, { manifest }), /unmanaged skill/);
  assert.equal(readFileSync(target, 'utf8'), userText);
  unlinkSync(target);
  const userDir = join(root, '.agents/skills/personal');
  mkdirSync(userDir);
  writeFileSync(join(userDir, 'SKILL.md'), userText);
  assert.equal(syncCodexSkills(root, { manifest }).removed, 0);
  assert.equal(readFileSync(join(userDir, 'SKILL.md'), 'utf8'), userText);
});

test('command export names must match their canonical command filename', () => {
  const { root } = fixture();
  const command = join(root, '.claude/commands/ready-plans.md');
  mkdirSync(dirname(command), { recursive: true });
  writeFileSync(command, '---\ndescription: List ready plans.\n---\n');
  assert.equal(
    renderEntrypoints(root, [{ name: 'ready-plans', source: '.claude/commands/ready-plans.md' }])
      .size,
    1,
  );
  assert.throws(
    () =>
      renderEntrypoints(root, [{ name: 'ready-plan', source: '.claude/commands/ready-plans.md' }]),
    /name differs/,
  );
});

test('regeneration refuses hard-linked outputs without changing either name', () => {
  const { root, source, target } = fixture();
  syncCodexSkills(root, { manifest });
  const outside = join(mkdtemp(join(tmpdir(), 'codex-hardlink-')), 'keep.md');
  linkSync(target, outside);
  const before = readFileSync(outside, 'utf8');
  writeFileSync(
    source,
    readFileSync(source, 'utf8').replace('Claim and execute', 'Safely execute'),
  );
  assert.throws(() => syncCodexSkills(root, { manifest }), /skill output file/);
  assert.equal(readFileSync(outside, 'utf8'), before);
  assert.equal(readFileSync(target, 'utf8'), before);
});

for (const shape of ['file', 'junction']) {
  test(`an output directory that is a ${shape} refuses before any generated entry changes`, () => {
    const { root, source, target } = fixture();
    syncCodexSkills(root, { manifest });
    const before = readFileSync(target, 'utf8');
    writeFileSync(
      source,
      readFileSync(source, 'utf8').replace('Claim and execute', 'Safely execute'),
    );
    const otherSource = join(root, 'coord/skills/second/SKILL.md');
    mkdirSync(dirname(otherSource), { recursive: true });
    writeFileSync(otherSource, '---\nname: second\ndescription: Second skill.\n---\n');
    const otherDir = join(root, '.agents/skills/second');
    const linkedDir = join(root, 'user-owned');
    if (shape === 'file') writeFileSync(otherDir, 'user file');
    else {
      mkdirSync(linkedDir);
      writeFileSync(join(linkedDir, 'keep.txt'), 'user asset');
      symlinkSync(linkedDir, otherDir, 'junction');
    }
    assert.throws(() =>
      syncCodexSkills(root, {
        manifest: [...manifest, { name: 'second', source: 'coord/skills/second/SKILL.md' }],
      }),
    );
    assert.equal(readFileSync(target, 'utf8'), before);
    if (shape === 'file') assert.equal(readFileSync(otherDir, 'utf8'), 'user file');
    else {
      assert.equal(existsSync(join(linkedDir, 'SKILL.md')), false);
      assert.equal(readFileSync(join(linkedDir, 'keep.txt'), 'utf8'), 'user asset');
    }
  });
}

test('regeneration does not touch a user directory at the former temporary path', () => {
  const { root, source, target } = fixture();
  syncCodexSkills(root, { manifest });
  const collision = `${target}.tmp.${process.pid}`;
  mkdirSync(collision);
  writeFileSync(join(collision, 'keep.txt'), 'user asset');
  writeFileSync(
    source,
    readFileSync(source, 'utf8').replace('Claim and execute', 'Safely execute'),
  );
  syncCodexSkills(root, { manifest });
  assert.equal(readFileSync(join(collision, 'keep.txt'), 'utf8'), 'user asset');
  assert.match(readFileSync(target, 'utf8'), /Safely execute/);
});

test('dangling output junctions refuse before another generated skill can change', () => {
  const { root, source, target } = fixture();
  syncCodexSkills(root, { manifest });
  const before = readFileSync(target, 'utf8');
  writeFileSync(
    source,
    readFileSync(source, 'utf8').replace('Claim and execute', 'Safely execute'),
  );
  const otherSource = join(root, 'coord/skills/second/SKILL.md');
  mkdirSync(dirname(otherSource), { recursive: true });
  writeFileSync(otherSource, '---\nname: second\ndescription: Second skill.\n---\n');
  const outside = join(mkdtemp(join(tmpdir(), 'codex-dangling-')), 'missing');
  symlinkSync(outside, join(root, '.agents/skills/second'), 'junction');
  assert.throws(() =>
    syncCodexSkills(root, {
      manifest: [...manifest, { name: 'second', source: 'coord/skills/second/SKILL.md' }],
    }),
  );
  assert.equal(readFileSync(target, 'utf8'), before, 'all containment validation precedes writes');
  assert.equal(existsSync(outside), false);
});

test('manifest rejects duplicate names, traversal, absent metadata and mismatched names', () => {
  const { root, source } = fixture();
  assert.throws(() => renderEntrypoints(root, [...manifest, ...manifest]), /duplicate/);
  assert.throws(
    () => renderEntrypoints(root, [{ name: '../escape', source: manifest[0].source }]),
    /invalid/,
  );
  assert.throws(
    () => renderEntrypoints(root, [{ name: 'escape', source: 'coord/skills/../../outside.md' }]),
    /invalid/,
  );
  writeFileSync(source, '---\nname: pickup-plan\n---\n');
  assert.throws(() => renderEntrypoints(root, manifest), /description/);
  writeFileSync(source, '---\nname: other\ndescription: A description.\n---\n');
  assert.throws(() => renderEntrypoints(root, manifest), /name differs/);
});

test('a canonical source directory linked outside the allowed tree is refused', () => {
  const { root } = fixture();
  const outside = mkdtemp(join(tmpdir(), 'codex-skills-outside-'));
  writeFileSync(join(outside, 'SKILL.md'), '---\nname: escape\ndescription: Outside.\n---\n');
  symlinkSync(outside, join(root, 'coord/skills/escape'), 'junction');
  assert.throws(
    () => renderEntrypoints(root, [{ name: 'escape', source: 'coord/skills/escape/SKILL.md' }]),
    /escaping canonical source/,
  );
});

test('the committed entrypoint set matches the canonical export manifest', () => {
  assert.ok(syncCodexSkills(REPO_ROOT, { check: true }).count >= 5);
});

test('an output parent linked outside the repository cannot create skills there', () => {
  const { root } = fixture();
  const outside = mkdtemp(join(tmpdir(), 'codex-skills-output-'));
  symlinkSync(outside, join(root, '.agents'), 'junction');
  assert.throws(() => syncCodexSkills(root, { manifest }), /output parent escapes/);
  assert.equal(existsSync(join(outside, 'skills')), false);
});

test('generated entrypoints name both Codex and Grok runtimes', () => {
  const { root, target } = fixture();
  syncCodexSkills(root, { manifest });
  const entry = readFileSync(target, 'utf8');
  assert.ok(entry.includes('coord/skills/codex-runtime.md'));
  assert.ok(entry.includes('coord/skills/grok-runtime.md'));
  for (const match of entry.matchAll(/\]\(([^)]+)\)/g)) {
    const linked = resolve(dirname(target), match[1]);
    assert.ok(existsSync(linked), 'broken relative link: ' + match[1]);
  }
});
