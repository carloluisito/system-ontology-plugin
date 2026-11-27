import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { git, showFile } from '../lib/git.mjs';
import { parseJson, readJson, sha256, stripBom, writeJsonStable } from '../lib/json.mjs';
import { dataDir, findRepoRoot, gitDir, matchGlob, toPosix, toRepoRelative } from '../lib/paths.mjs';
import { makeRepo, pluginRoot, tmpDir } from './helpers.mjs';

test('writeJsonStable sorts keys', () => {
  const file = join(tmpDir(), 'nested', 'out.json');
  writeJsonStable(file, { b: 1, a: { d: 1, c: 2 } });
  assert.equal(readFileSync(file, 'utf8'), '{\n  "a": {\n    "c": 2,\n    "d": 1\n  },\n  "b": 1\n}\n');
});

test('writeJsonStable keeps array order and sorts keys inside arrays', () => {
  const file = join(tmpDir(), 'o.json');
  writeJsonStable(file, { l: [{ z: 1, a: 2 }, 3] });
  assert.deepEqual(readJson(file), { l: [{ a: 2, z: 1 }, 3] });
  assert.match(readFileSync(file, 'utf8'), /"a": 2,\n\s+"z": 1/);
});

test('readJson throws with path when invalid and no fallback, returns fallback otherwise', () => {
  const file = join(tmpDir(), 'bad.json');
  writeFileSync(file, '{nope');
  assert.throws(() => readJson(file), (e) => e instanceof Error && e.message.includes(file));
  assert.throws(() => readJson(join(tmpDir(), 'missing.json')), /missing\.json/);
  assert.equal(readJson(file, null), null);
  assert.deepEqual(readJson(join(tmpDir(), 'missing.json'), {}), {});
});

test('sha256 is hex of utf8 text', () => {
  assert.equal(sha256('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('toPosix converts backslashes', () => {
  assert.equal(toPosix('a\\b\\c'), 'a/b/c');
});

test('toRepoRelative handles backslashes and drive case', () => {
  if (process.platform === 'win32') {
    assert.equal(toRepoRelative('C:\\Repo', 'c:\\Repo\\api\\openapi.yaml'), 'api/openapi.yaml');
    assert.equal(toRepoRelative('C:\\Repo', 'D:\\Repo\\api\\openapi.yaml'), null);
    assert.equal(toRepoRelative('C:\\Repo', 'C:\\Repository\\a.txt'), null);
    assert.equal(toRepoRelative('C:\\r', 'C:\\other\\a'), null);
  } else {
    assert.equal(toRepoRelative('/r', '/r/a/b'), 'a/b');
    assert.equal(toRepoRelative('/r', '/rx/a'), null);
    assert.equal(toRepoRelative('/r', '/other/a'), null);
  }
});

test('matchGlob table', () => {
  const table = [
    ['**/money/**', 'src/money/fmt.ts', true],
    ['**/money/**', 'money/fmt.ts', true],
    ['src/**', 'src/a/b.ts', true],
    ['src/**', 'lib/a.ts', false],
    ['*.proto', 'proto/x.proto', true],
    ['*.proto', 'x.proto', true],
    ['/api/*.yaml', 'x/api/a.yaml', false],
    ['/api/*.yaml', 'api/a.yaml', true],
    ['/api/*.yaml', 'api/sub/a.yaml', false],
    ['api/?.yaml', 'api/a.yaml', true],
    ['api/?.yaml', 'api/ab.yaml', false],
    ['src/*.ts', 'src/a/b.ts', false],
    ['openapi.yaml', 'deep/dir/openapi.yaml', true],
    ['a+b.(x)', 'a+b.(x)', true],
  ];
  for (const [glob, path, want] of table) assert.equal(matchGlob(glob, path), want, `${glob} vs ${path}`);
});

test('dataDir prefers CLAUDE_PLUGIN_DATA', () => {
  assert.equal(dataDir({ env: { CLAUDE_PLUGIN_DATA: '/d/x' }, pluginRoot: '/p', home: '/h' }), '/d/x');
});

test('dataDir ignores unexpanded CLAUDE_PLUGIN_DATA and derives from cache layout', () => {
  const root = tmpDir();
  const pluginRoot = join(root, 'plugins', 'cache', 'mkt', 'system-ontology', '0.1.0');
  mkdirSync(join(pluginRoot, '.claude-plugin'), { recursive: true });
  writeFileSync(join(pluginRoot, '.claude-plugin', 'plugin.json'), '{"name":"system-ontology"}');
  const got = dataDir({ env: { CLAUDE_PLUGIN_DATA: '${CLAUDE_PLUGIN_DATA}' }, pluginRoot, home: '/h' });
  assert.equal(toPosix(got), `${toPosix(join(root, 'plugins'))}/data/system-ontology-mkt`);
});

test('dataDir falls back to inline source under the home config dir', () => {
  const pluginRoot = tmpDir();
  const got = toPosix(dataDir({ env: {}, pluginRoot, home: '/h' }));
  assert.ok(got.endsWith('/.claude/plugins/data/system-ontology-inline'), got);
});

test('findRepoRoot and gitDir', () => {
  const repo = makeRepo('orders-svc');
  mkdirSync(join(repo, 'a', 'b'), { recursive: true });
  assert.equal(toPosix(findRepoRoot(join(repo, 'a', 'b'))), toPosix(repo));
  assert.equal(findRepoRoot(tmpDir()), null);
  assert.equal(toPosix(gitDir(repo)), toPosix(join(repo, '.git')));
});

test('gitDir follows a .git file (worktree)', () => {
  const dir = tmpDir();
  writeFileSync(join(dir, '.git'), 'gitdir: ../real/.git/worktrees/w\n');
  assert.equal(toPosix(gitDir(dir)), toPosix(resolve(dir, '../real/.git/worktrees/w')));
});

test('git never throws', () => {
  const repo = makeRepo('orders-svc');
  const ok = git(['rev-parse', '--is-inside-work-tree'], { cwd: repo });
  assert.equal(ok.ok, true);
  assert.equal(ok.stdout.trim(), 'true');
  const bad = git(['no-such-subcommand'], { cwd: repo });
  assert.equal(bad.ok, false);
  assert.notEqual(bad.code, 0);
  const noCwd = git(['status'], { cwd: join(tmpDir(), 'does-not-exist') });
  assert.equal(noCwd.ok, false);
});

test('git merges env over process.env', () => {
  const r = git(['var', 'GIT_EDITOR'], { env: { GIT_EDITOR: 'so-test-editor' } });
  assert.equal(r.ok, true);
  assert.equal(r.stdout.trim(), 'so-test-editor');
});

test('showFile reads a committed file and returns null for missing path', () => {
  const repo = makeRepo('orders-svc');
  assert.match(showFile(repo, 'HEAD', 'README.md'), /orders-svc/);
  assert.equal(showFile(repo, 'HEAD', 'nope/missing.yaml'), null);
  assert.equal(showFile(repo, 'no-such-ref', 'README.md'), null);
});

test('parseJson and stripBom drop one leading byte-order mark', () => {
  assert.deepEqual(parseJson('\uFEFF{"a":1}'), { a: 1 });
  assert.equal(stripBom('\uFEFFx\uFEFF'), 'x\uFEFF');
  assert.throws(() => parseJson('\uFEFF\uFEFF{}'));
});

test('lib sources never embed a literal byte-order mark; BOM handling goes through json.mjs', () => {
  const libDir = join(pluginRoot, 'lib');
  const files = readdirSync(libDir, { recursive: true }).filter((f) => String(f).endsWith('.mjs'));
  for (const file of files) {
    const text = readFileSync(join(libDir, file), 'utf8');
    assert.ok(!text.includes('\uFEFF'), `${file}: literal BOM character`);
    if (!String(file).endsWith('json.mjs')) assert.ok(!text.includes('\uFEFF'), `${file}: use stripBom/parseJson from json.mjs`);
  }
});
