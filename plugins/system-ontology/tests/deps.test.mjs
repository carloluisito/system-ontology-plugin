import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { extractDeps, extractDepsFromFile } from '../lib/extract/deps.mjs';
import { findCodeowners, parseCodeowners } from '../lib/extract/codeowners.mjs';
import { makeRepo, tmpDir } from './helpers.mjs';

const fixture = (name) => readFileSync(new URL(`./fixtures/deps/${name}`, import.meta.url), 'utf8');
const pkgs = (relPath, text) => extractDepsFromFile(relPath, text);

function write(root, rel, text) {
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

test('npm package.json', () => {
  assert.deepEqual(extractDeps(makeRepo('orders-svc')), [{ ecosystem: 'npm', package: '@acme/money' }]);
  const text = JSON.stringify({
    dependencies: { b: '1' },
    devDependencies: { a: '1' },
    peerDependencies: { '@s/c': '1' },
    scripts: { x: 'y' },
  });
  assert.deepEqual(pkgs('package.json', text), [
    { ecosystem: 'npm', package: 'b' },
    { ecosystem: 'npm', package: 'a' },
    { ecosystem: 'npm', package: '@s/c' },
  ]);
});

test('npm unparseable package.json is skipped', () => {
  assert.deepEqual(pkgs('package.json', '{ not json'), []);
  assert.deepEqual(pkgs('package.json', '[1]'), []);
  assert.deepEqual(pkgs('package.json', JSON.stringify({ dependencies: ['x'] })), []);
});

test('go.mod require lines and block', () => {
  assert.deepEqual(pkgs('go.mod', fixture('go.mod')), [
    { ecosystem: 'go', package: 'github.com/google/uuid' },
    { ecosystem: 'go', package: 'github.com/acme/money' },
    { ecosystem: 'go', package: 'golang.org/x/text' },
  ]);
  const text = 'module m\r\n\r\nrequire (\r\n\t// comment\r\n\texample.com/a v1.0.0\r\n)\r\nreplace example.com/b => ../b\r\nexclude example.com/c v1.0.0\r\n';
  assert.deepEqual(pkgs('go.mod', text), [{ ecosystem: 'go', package: 'example.com/a' }]);
});

test('maven pom.xml', () => {
  assert.deepEqual(extractDeps(makeRepo('billing-svc')), [{ ecosystem: 'maven', package: 'com.acme:money' }]);
  const text = `<project>
  <parent><groupId>org.p</groupId><artifactId>parent</artifactId></parent>
  <!-- <dependency><groupId>x</groupId><artifactId>commented</artifactId></dependency> -->
  <dependencies>
    <dependency><artifactId> lib </artifactId><groupId> g.h </groupId><scope>test</scope></dependency>
    <dependency><groupId>\${project.groupId}</groupId><artifactId>sibling</artifactId></dependency>
  </dependencies></project>`;
  assert.deepEqual(pkgs('pom.xml', text), [{ ecosystem: 'maven', package: 'g.h:lib' }]);
});

test('gradle kts strings', () => {
  assert.deepEqual(pkgs('build.gradle.kts', fixture('build.gradle.kts')), [
    { ecosystem: 'gradle', package: 'com.acme:money' },
    { ecosystem: 'gradle', package: 'org.junit.jupiter:junit-jupiter' },
  ]);
});

test('gradle groovy single quotes, comments, and unversioned coordinates', () => {
  const text = `dependencies {
  api 'com.acme:money:1.2.0'
  // implementation 'old:gone:1'
  /* implementation 'old:blocked:1' */
  implementation platform("org.springframework.boot:spring-boot-dependencies:3.2.0")
  implementation "org.slf4j:slf4j-api"
  implementation project(":app")
  url = "https://example.com/x"
}`;
  assert.deepEqual(pkgs('build.gradle', text), [
    { ecosystem: 'gradle', package: 'com.acme:money' },
    { ecosystem: 'gradle', package: 'org.springframework.boot:spring-boot-dependencies' },
    { ecosystem: 'gradle', package: 'org.slf4j:slf4j-api' },
  ]);
});

test('pypi requirements.txt normalises names', () => {
  assert.deepEqual(pkgs('requirements.txt', fixture('requirements.txt')), [
    { ecosystem: 'pypi', package: 'flask' },
    { ecosystem: 'pypi', package: 'python-dateutil' },
  ]);
  const text = 'requests[security]>=2 ; python_version < "3"\r\nZope.Interface\r\nfoo @ https://x.test/foo.whl\r\ngit+https://x.test/r.git\r\n-e .\r\n--index-url https://x.test\r\n';
  assert.deepEqual(pkgs('requirements.txt', text), [
    { ecosystem: 'pypi', package: 'requests' },
    { ecosystem: 'pypi', package: 'zope-interface' },
    { ecosystem: 'pypi', package: 'foo' },
  ]);
});

test('pypi pyproject.toml project dependencies', () => {
  assert.deepEqual(extractDeps(makeRepo('notify-svc')), [{ ecosystem: 'pypi', package: 'requests' }]);
  const text = `[project]
name = "x"
dependencies = [
  "Uvicorn[standard]>=0.20",  # server
  'my_pkg.sub ~= 1.0',
]
optional-dependencies = { dev = ["pytest"] }

[tool.other]
dependencies = ["nope"]
`;
  assert.deepEqual(pkgs('pyproject.toml', text), [
    { ecosystem: 'pypi', package: 'uvicorn' },
    { ecosystem: 'pypi', package: 'my-pkg-sub' },
  ]);
});

test('pypi pyproject.toml poetry dependencies', () => {
  const text = `[tool.poetry]
name = "x"

[tool.poetry.dependencies]
python = "^3.11"
Django = { version = "^4", extras = ["argon2"] }
"my_lib" = "^1"

[tool.poetry.dependencies.celery]
version = "5"

[tool.poetry.dev-dependencies]
pytest = "^7"
`;
  assert.deepEqual(pkgs('pyproject.toml', text), [
    { ecosystem: 'pypi', package: 'django' },
    { ecosystem: 'pypi', package: 'my-lib' },
    { ecosystem: 'pypi', package: 'celery' },
  ]);
});

test('nuget csproj PackageReference', () => {
  assert.deepEqual(pkgs('app.csproj', fixture('app.csproj')), [
    { ecosystem: 'nuget', package: 'Newtonsoft.Json' },
    { ecosystem: 'nuget', package: 'Acme.Money' },
  ]);
  const text = `<Project><ItemGroup><PackageReference Version='1' Include='A.B'>
</PackageReference><!-- <PackageReference Include="Gone" /> --></ItemGroup></Project>`;
  assert.deepEqual(pkgs('x/y.csproj', text), [{ ecosystem: 'nuget', package: 'A.B' }]);
});

test('cargo dependencies', () => {
  assert.deepEqual(pkgs('Cargo.toml', fixture('Cargo.toml')), [
    { ecosystem: 'cargo', package: 'serde' },
    { ecosystem: 'cargo', package: 'acme-money' },
  ]);
  const text = `[dependencies]
tokio.workspace = true
json = { package = "serde_json", version = "1" }

[dependencies.regex]
version = "1"

[dev-dependencies]
criterion = "0.5"
`;
  assert.deepEqual(pkgs('Cargo.toml', text), [
    { ecosystem: 'cargo', package: 'tokio' },
    { ecosystem: 'cargo', package: 'serde_json' },
    { ecosystem: 'cargo', package: 'regex' },
  ]);
});

test('extractDeps walks root and one level, dedupes, sorts, skips vendored dirs', () => {
  const root = tmpDir('so-deps-');
  write(root, 'package.json', JSON.stringify({ dependencies: { zed: '1', alpha: '1' } }));
  write(root, 'svc/package.json', JSON.stringify({ dependencies: { alpha: '2' } }));
  write(root, 'svc/go.mod', 'module m\nrequire example.com/x v1\n');
  write(root, 'svc/deep/package.json', JSON.stringify({ dependencies: { tooDeep: '1' } }));
  write(root, 'node_modules/package.json', JSON.stringify({ dependencies: { hidden: '1' } }));
  write(root, 'vendor/go.mod', 'module m\nrequire example.com/vendored v1\n');
  write(root, '.git/package.json', JSON.stringify({ dependencies: { git: '1' } }));
  write(root, 'build/package.json', JSON.stringify({ dependencies: { built: '1' } }));
  assert.deepEqual(extractDeps(root), [
    { ecosystem: 'go', package: 'example.com/x' },
    { ecosystem: 'npm', package: 'alpha' },
    { ecosystem: 'npm', package: 'zed' },
  ]);
});

test('extractDeps on empty or missing root returns []', () => {
  assert.deepEqual(extractDeps(tmpDir('so-deps-')), []);
  assert.deepEqual(extractDeps(join(tmpDir('so-deps-'), 'missing')), []);
});

test('codeowners parse', () => {
  const text = [
    '# comment',
    '',
    '* @acme/orders',
    '/docs/ @a @b # trailing comment',
    '\\#hash.txt @c',
    '*.js',
    '[Section]',
    '^[Optional][2] @ignored',
    '[ab].js @d',
    '   /src/  dev@example.com   ',
    '',
  ].join('\n');
  assert.deepEqual(parseCodeowners(text), [
    { pattern: '*', owners: ['@acme/orders'] },
    { pattern: '/docs/', owners: ['@a', '@b'] },
    { pattern: '\\#hash.txt', owners: ['@c'] },
    { pattern: '*.js', owners: [] },
    { pattern: '[ab].js', owners: ['@d'] },
    { pattern: '/src/', owners: ['dev@example.com'] },
  ]);
});

test('codeowners CRLF', () => {
  assert.deepEqual(parseCodeowners('﻿# c\r\n* @acme/orders\r\n/api/ @acme/api @acme/orders\r\n'), [
    { pattern: '*', owners: ['@acme/orders'] },
    { pattern: '/api/', owners: ['@acme/api', '@acme/orders'] },
  ]);
});

test('codeowners location precedence (.github first)', () => {
  const root = tmpDir('so-co-');
  assert.equal(findCodeowners(root), null);
  write(root, '.gitlab/CODEOWNERS', '* @gitlab\n');
  assert.deepEqual(findCodeowners(root), { path: '.gitlab/CODEOWNERS', entries: [{ pattern: '*', owners: ['@gitlab'] }] });
  write(root, 'docs/CODEOWNERS', '* @docs\n');
  assert.equal(findCodeowners(root).path, 'docs/CODEOWNERS');
  write(root, 'CODEOWNERS', '* @root\n');
  assert.equal(findCodeowners(root).path, 'CODEOWNERS');
  write(root, '.github/CODEOWNERS', '* @github\n');
  assert.deepEqual(findCodeowners(root), { path: '.github/CODEOWNERS', entries: [{ pattern: '*', owners: ['@github'] }] });
});

test('codeowners found in fixture org repo', () => {
  assert.deepEqual(findCodeowners(makeRepo('orders-svc')), { path: 'CODEOWNERS', entries: [{ pattern: '*', owners: ['@acme/orders'] }] });
});
