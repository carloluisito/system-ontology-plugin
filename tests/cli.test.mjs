import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { pluginRoot, runCli } from './helpers.mjs';

test('version prints plugin.json version', () => {
  const { version } = JSON.parse(readFileSync(join(pluginRoot, '.claude-plugin', 'plugin.json'), 'utf8'));
  const r = runCli(['--version']);
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), version);
});

test('unknown command exits 2', () => {
  const r = runCli(['nope']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /unknown command/);
});
