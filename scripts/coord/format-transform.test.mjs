// git-init-env-ok: every fixture Git subprocess explicitly receives gitRepoIsolatedEnv(); no init inherits repository selectors.
// New module's name-paired tests: prove object-space formatting and review identity together.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, rmSync, mkdtempSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { gitRepoIsolatedEnv } from './child-env.mjs';
function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'format-transform-'));
  const g = (dir, args) =>
    execFileSync('git', ['-C', dir, ...args], {
      env: gitRepoIsolatedEnv(),
      encoding: 'utf8',
    }).trim();
  g(root, ['init', '-q', '-b', 'master']);
  g(root, ['config', 'user.email', 'fixture@example.test']);
  g(root, ['config', 'user.name', 'Fixture']);
  g(root, ['commit', '--allow-empty', '-qm', 'base']);
  return { root, main: root, g };
}
import { formatTree, formatContents } from './format-transform.mjs';
import { rangePatchId, commitPatchIds } from './land-lib.mjs';

test('relative repository paths format successfully through direct and review patch-ID callers', () => {
  const s = sandbox();
  try {
    const base = s.g(s.main, ['rev-parse', 'HEAD']);
    writeFileSync(join(s.main, 'code.js'), 'const x={value:1};\n');
    s.g(s.main, ['add', '.']);
    s.g(s.main, ['commit', '-qm', 'authored']);
    const [tree, patchId] = JSON.parse(
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
      import { formatTree } from ${JSON.stringify(new URL('./format-transform.mjs', import.meta.url).href)};
      import { rangePatchId } from ${JSON.stringify(new URL('./land-lib.mjs', import.meta.url).href)};
      console.log(JSON.stringify([formatTree('.', { tree: 'HEAD', base: ${JSON.stringify(base)} }),
        rangePatchId('.', 'HEAD', ${JSON.stringify(base)})]));
    `,
        ],
        { cwd: s.main, env: gitRepoIsolatedEnv(), encoding: 'utf8' },
      ),
    );
    assert.equal(s.g(s.main, ['show', `${tree}:code.js`]), 'const x = { value: 1 };');
    assert.ok(patchId);
    assert.equal(patchId, rangePatchId(s.main, 'HEAD', base));
  } finally {
    rmSync(s.root, { recursive: true, force: true });
  }
});

test('selected literal bracket paths retain nested candidate configuration and ignored bytes', () => {
  const s = sandbox();
  try {
    mkdirSync(join(s.main, 'nested', '[slug]'), { recursive: true });
    mkdirSync(join(s.main, 'unrelated'));
    writeFileSync(join(s.main, '.prettierrc.json'), '{"singleQuote":false}\n');
    writeFileSync(join(s.main, 'nested', '.prettierrc.json'), '{"singleQuote":true}\n');
    writeFileSync(join(s.main, '.prettierignore'), 'nested/**/ignored.js\n');
    writeFileSync(join(s.main, 'nested', '[slug]', 'page.js'), 'const x="hi";\n');
    writeFileSync(join(s.main, 'nested', '[slug]', 'ignored.js'), 'const x="hi";\n');
    writeFileSync(join(s.main, 'unrelated', 'bad.json'), '{ broken');
    writeFileSync(join(s.main, 'file[1].js'), 'const x="hi";\n');
    s.g(s.main, ['add', '.']);
    s.g(s.main, ['commit', '-qm', 'candidate']);
    writeFileSync(join(s.main, 'nested', '.prettierrc.json'), '{"singleQuote":false}\n');
    const paths = ['nested/[slug]/page.js', 'nested/[slug]/ignored.js', 'file[1].js'];
    const tree = formatTree(s.main, { tree: 'HEAD', paths });
    assert.equal(s.g(s.main, ['show', `${tree}:nested/[slug]/page.js`]), "const x = 'hi';");
    assert.equal(s.g(s.main, ['show', `${tree}:nested/[slug]/ignored.js`]), 'const x="hi";');
    assert.equal(s.g(s.main, ['show', `${tree}:unrelated/bad.json`]), '{ broken');
    assert.equal(s.g(s.main, ['show', `${tree}:file[1].js`]), 'const x = "hi";');
  } finally {
    rmSync(s.root, { recursive: true, force: true });
  }
});

test('authored content normalizes to published bytes using committed nested settings and ignore rules', () => {
  const s = sandbox();
  try {
    mkdirSync(join(s.main, 'nested', '[slug]'), { recursive: true });
    writeFileSync(join(s.main, '.prettierrc.json'), '{"singleQuote":false}\n');
    writeFileSync(join(s.main, 'nested', '.prettierrc.json'), '{"singleQuote":true}\n');
    writeFileSync(join(s.main, '.prettierignore'), 'nested/**/ignored.js\n');
    writeFileSync(join(s.main, '.gitignore'), 'git-ignored.js\n');
    const contents = {
      'plan.md': '# Plan\n\n|one|two|\n|---|---|\n|a|b|\n',
      'nested/[slug]/page.js': 'const x="hi";\n',
      'nested/[slug]/ignored.js': 'const x="hi";\n',
      'git-ignored.js': 'const x="hi";\n',
      'binary.js': 'const x=\0"hi";\n',
      'unsupported.custom': 'unformatted={"x":1}',
    };
    for (const [path, content] of Object.entries(contents)) {
      writeFileSync(join(s.main, path), content);
    }
    s.g(s.main, ['add', '-f', '.']);
    s.g(s.main, ['commit', '-qm', 'candidate']);
    const paths = Object.keys(contents);
    const tree = formatTree(s.main, { tree: 'HEAD', paths });
    // Working-tree settings must have no effect on either formatting entrypoint.
    writeFileSync(join(s.main, '.prettierrc.json'), '{"singleQuote":true}\n');
    writeFileSync(join(s.main, 'nested', '.prettierrc.json'), '{"singleQuote":false}\n');
    writeFileSync(join(s.main, '.prettierignore'), 'plan.md\n');
    writeFileSync(join(s.main, '.gitignore'), 'nested/\n');
    const formatted = formatContents(s.main, { tree: 'HEAD', contents });
    assert.deepEqual(Object.keys(formatted), paths);
    for (const path of paths) {
      const published = execFileSync('git', ['-C', s.main, 'show', `${tree}:${path}`], {
        env: gitRepoIsolatedEnv(),
        encoding: 'utf8',
      });
      assert.equal(formatted[path], published, path);
    }
    assert.equal(formatted['nested/[slug]/page.js'], "const x = 'hi';\n");
    assert.equal(formatted['nested/[slug]/ignored.js'], contents['nested/[slug]/ignored.js']);
    assert.equal(formatted['git-ignored.js'], contents['git-ignored.js']);
    assert.notEqual(formatted['plan.md'], contents['plan.md']);
    assert.deepEqual(formatContents(s.main, { tree: 'HEAD', contents: formatted }), formatted);
    assert.deepEqual(contents['nested/[slug]/page.js'], 'const x="hi";\n');
    // New plans need only a settings tree; their path need not exist in that tree.
    assert.deepEqual(
      formatContents(s.main, { tree: 'HEAD', contents: { 'nested/new.js': 'const x="hi";\n' } }),
      { 'nested/new.js': "const x = 'hi';\n" },
    );
    assert.deepEqual(formatContents(s.main, { tree: 'HEAD', contents: {} }), {});
  } finally {
    rmSync(s.root, { recursive: true, force: true });
  }
});

test('formats candidate blobs using committed settings; preserves ignored bytes, binary and executable mode', () => {
  const s = sandbox();
  try {
    const base = s.g(s.main, ['rev-parse', 'HEAD']);
    writeFileSync(join(s.main, '.prettierrc.json'), '{"singleQuote":true}\n');
    writeFileSync(join(s.main, '.prettierignore'), 'ignored.js\n');
    writeFileSync(join(s.main, 'run.js'), 'const x="hi";\n');
    writeFileSync(join(s.main, 'ignored.js'), 'const x="hi";\n');
    writeFileSync(join(s.main, 'binary.js'), Buffer.from([0, 255, 13]));
    writeFileSync(join(s.main, 'invalid.js'), Buffer.from([255, 254]));
    writeFileSync(join(s.main, 'link.js'), 'run.js');
    writeFileSync(join(s.main, 'unsupported.custom'), 'unformatted={"x":1}');
    s.g(s.main, ['add', '.']);
    s.g(s.main, ['update-index', '--chmod=+x', 'run.js']);
    const linkSha = s.g(s.main, ['rev-parse', ':link.js']);
    s.g(s.main, ['update-index', '--cacheinfo', `120000,${linkSha},link.js`]);
    s.g(s.main, ['commit', '-qm', 'candidate']);
    const tip = s.g(s.main, ['rev-parse', 'HEAD']);
    writeFileSync(join(s.main, '.prettierrc.json'), '{"singleQuote":false}\n');
    writeFileSync(join(s.main, '.prettierignore'), 'run.js\n');
    const tree = formatTree(s.main, { tree: tip, base });
    assert.equal(s.g(s.main, ['show', `${tree}:run.js`]), "const x = 'hi';");
    assert.equal(s.g(s.main, ['show', `${tree}:ignored.js`]), 'const x="hi";');
    assert.equal(s.g(s.main, ['show', `${tree}:unsupported.custom`]), 'unformatted={"x":1}');
    assert.match(s.g(s.main, ['ls-tree', tree, 'run.js']), /^100755 /);
    for (const path of ['link.js', 'invalid.js']) {
      assert.equal(s.g(s.main, ['ls-tree', tree, path]), s.g(s.main, ['ls-tree', tip, path]));
    }
    assert.match(s.g(s.main, ['ls-tree', tree, 'link.js']), /^120000 /);
    assert.equal(
      s.g(s.main, ['rev-parse', `${tree}:binary.js`]),
      s.g(s.main, ['rev-parse', `${tip}:binary.js`]),
    );
    assert.equal(formatTree(s.main, { tree, base }), tree);
    assert.equal(s.g(s.main, ['show', 'HEAD:run.js']), 'const x="hi";');
  } finally {
    rmSync(s.root, { recursive: true, force: true });
  }
});

test('review patch identity survives formatting but changes for authored content', () => {
  const s = sandbox();
  try {
    const base = s.g(s.main, ['rev-parse', 'HEAD']);
    writeFileSync(join(s.main, 'code.js'), 'const x={value:1};\n');
    s.g(s.main, ['add', 'code.js']);
    s.g(s.main, ['commit', '-qm', 'authored']);
    const tip = s.g(s.main, ['rev-parse', 'HEAD']);
    const tree = formatTree(s.main, { tree: tip, base });
    const formatted = s.g(s.main, ['commit-tree', tree, '-p', base, '-m', 'formatted']);
    assert.ok(rangePatchId(s.main, tip, base));
    assert.equal(rangePatchId(s.main, tip, base), rangePatchId(s.main, formatted, base));
    assert.deepEqual(
      Object.keys(commitPatchIds(s.main, `${base}..${tip}`)),
      Object.keys(commitPatchIds(s.main, `${base}..${formatted}`)),
    );
    assert.equal(commitPatchIds(s.main, 'missing^!'), null);
    writeFileSync(join(s.main, 'code.js'), 'const x={value:2};\n');
    s.g(s.main, ['add', 'code.js']);
    s.g(s.main, ['commit', '-qm', 'different meaning']);
    assert.notEqual(rangePatchId(s.main, tip, base), rangePatchId(s.main, 'HEAD', base));
  } finally {
    rmSync(s.root, { recursive: true, force: true });
  }
});

test('malformed supported source fails with the affected path and does not rewrite checkout', () => {
  const s = sandbox();
  try {
    const base = s.g(s.main, ['rev-parse', 'HEAD']);
    writeFileSync(join(s.main, 'bad.json'), '{ not json');
    s.g(s.main, ['add', 'bad.json']);
    s.g(s.main, ['commit', '-qm', 'malformed source']);
    assert.throws(() => formatTree(s.main, { tree: 'HEAD', base }), /format-transform: bad.json:/);
    assert.equal(s.g(s.main, ['show', 'HEAD:bad.json']), '{ not json');
  } finally {
    rmSync(s.root, { recursive: true, force: true });
  }
});

test('a land with more changed paths than one Windows command line can carry formats in bounded git calls', () => {
  const s = sandbox();
  try {
    const base = s.g(s.main, ['rev-parse', 'HEAD']);
    // Long names are built in the index, never on disk, so no filesystem path limit applies.
    const blob = execFileSync('git', ['-C', s.main, 'hash-object', '-w', '--stdin'], {
      env: gitRepoIsolatedEnv(),
      input: 'row\n',
      encoding: 'utf8',
    }).trim();
    const code = execFileSync('git', ['-C', s.main, 'hash-object', '-w', '--stdin'], {
      env: gitRepoIsolatedEnv(),
      input: 'const x={value:1};\n',
      encoding: 'utf8',
    }).trim();
    const pad = 'x'.repeat(200);
    const paths = Array.from(
      { length: 100 },
      (_, i) => `data/dir-${i}-${pad}/file-${i}-${pad}.txt`,
    );
    const codePath = `data/dir-99-${pad}/code.js`;
    const info = [...paths.map((p) => `100644 ${blob}\t${p}`), `100644 ${code}\t${codePath}`];
    execFileSync('git', ['-C', s.main, 'update-index', '--add', '--index-info'], {
      env: gitRepoIsolatedEnv(),
      input: `${info.join('\n')}\n`,
    });
    s.g(s.main, ['commit', '-qm', 'large candidate']);
    assert.ok(paths.join(' ').length > 40000);
    let longest = 0;
    let catFileCalls = 0;
    const git = (args, opts = {}) => {
      longest = Math.max(longest, args.join(' ').length);
      if (args[0] === 'cat-file') catFileCalls++;
      return execFileSync('git', ['-C', s.main, ...args], {
        env: gitRepoIsolatedEnv(),
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        ...opts,
      });
    };
    const tree = formatTree(s.main, { tree: 'HEAD', base, git });
    assert.ok(longest < 32767, `longest git command line was ${longest} characters`);
    // Read by blob id: a `<tree>:<path>` argument this long fails Windows' stat.
    const shaOf = new Map(
      s
        .g(s.main, ['ls-tree', '-r', '-z', tree])
        .split(' ')
        .filter(Boolean)
        .map((r) => [r.slice(r.indexOf('	') + 1), r.split(' ')[2].split('	')[0]]),
    );
    assert.equal(s.g(s.main, ['cat-file', 'blob', shaOf.get(codePath)]), 'const x = { value: 1 };');
    assert.equal(shaOf.get(paths[0]), blob);
    assert.equal(catFileCalls, 1);

    // Prettier ignores node_modules without a settings file: no blobs should be read.
    const ignoredPaths = Array.from({ length: 1000 }, (_, i) => `node_modules/ignored-${i}.js`);
    const formattablePaths = Array.from({ length: 1000 }, (_, i) => `src/file-${i}.js`);
    const settings = execFileSync('git', ['-C', s.main, 'hash-object', '-w', '--stdin'], {
      env: gitRepoIsolatedEnv(),
      input: '{}\n',
      encoding: 'utf8',
    }).trim();
    execFileSync('git', ['-C', s.main, 'update-index', '--add', '--index-info'], {
      env: gitRepoIsolatedEnv(),
      input:
        [
          ...ignoredPaths.map((p) => `100644 ${code}\t${p}`),
          ...formattablePaths.map((p) => `100644 ${code}\t${p}`),
        ].join('\n') + '\n',
    });
    const rawTree = s.g(s.main, ['write-tree']);
    catFileCalls = 0;
    assert.equal(formatTree(s.main, { tree: rawTree, paths: ignoredPaths, git }), rawTree);
    assert.equal(catFileCalls, 0);

    // Count settings overhead separately, then bound the 1,000 candidate reads.
    execFileSync('git', ['-C', s.main, 'update-index', '--add', '--index-info'], {
      env: gitRepoIsolatedEnv(),
      input: `100644 ${settings}\t.prettierrc.json\n`,
    });
    const configuredTree = s.g(s.main, ['write-tree']);
    catFileCalls = 0;
    assert.equal(
      formatTree(s.main, { tree: configuredTree, paths: ignoredPaths, git }),
      configuredTree,
    );
    const k = catFileCalls;
    assert.ok(k <= 10, `settings reads made ${k} cat-file calls`);
    catFileCalls = 0;
    const formattedTree = formatTree(s.main, {
      tree: configuredTree,
      paths: formattablePaths,
      git,
    });
    assert.ok(catFileCalls <= Math.ceil(formattablePaths.length / 256) + k);
    assert.equal(
      s.g(s.main, ['show', `${formattedTree}:${formattablePaths[999]}`]),
      'const x = { value: 1 };',
    );
    assert.ok(longest < 32767);
  } finally {
    rmSync(s.root, { recursive: true, force: true });
  }
});

test('formatTree honours stdin passed to the injected git runner', () => {
  const s = sandbox();
  try {
    writeFileSync(join(s.main, 'code.js'), 'const x={value:1};\n');
    s.g(s.main, ['add', '.']);
    const rawTree = s.g(s.main, ['write-tree']);
    const inputs = [];
    const git = (args, opts = {}) => {
      if (args[0] === 'cat-file') {
        assert.deepEqual(args, ['cat-file', '--batch']);
        assert.equal(opts.encoding, 'buffer');
        inputs.push(opts.input.toString());
      }
      return execFileSync('git', ['-C', s.main, ...args], {
        env: gitRepoIsolatedEnv(),
        encoding: 'utf8',
        ...opts,
      });
    };
    const tree = formatTree(s.main, { tree: rawTree, paths: ['code.js'], git });
    assert.deepEqual(inputs, [s.g(s.main, ['rev-parse', `${rawTree}:code.js`]) + '\n']);
    assert.equal(s.g(s.main, ['show', `${tree}:code.js`]), 'const x = { value: 1 };');
  } finally {
    rmSync(s.root, { recursive: true, force: true });
  }
});
