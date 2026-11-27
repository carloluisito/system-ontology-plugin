import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { git } from '../lib/git.mjs';
import { parseRepoUrl } from '../lib/hosts/common.mjs';
import { HostUnsupportedError, hostFor } from '../lib/hosts/index.mjs';
import { readJson } from '../lib/json.mjs';
import { makeRepo, pluginRoot } from './helpers.mjs';

const MANIFEST_PATH = join(pluginRoot, 'tests', 'fixtures', 'org', 'orders-svc', '.ontology', 'manifest.json');
const manifest = () => readJson(MANIFEST_PATH);

function fakeFetch(responses) {
  const calls = [];
  const queue = Array.isArray(responses) ? [...responses] : null;
  const impl = async (url, init) => {
    calls.push({ url, headers: init?.headers });
    const r = queue ? queue.shift() : responses(url);
    if (r instanceof Error) throw r;
    return new Response(r.body ?? '', { status: r.status ?? 200, headers: r.headers ?? {} });
  };
  impl.calls = calls;
  return impl;
}

const json = (value, extra = {}) => ({ body: JSON.stringify(value), ...extra });

const ghRepo = { id: 'orders-svc', url: 'https://github.com/acme/orders-svc.git', host: 'github', defaultBranch: 'main' };
const glRepo = { id: 'orders-svc', url: 'https://gitlab.com/acme/sub/orders-svc.git', host: 'gitlab', defaultBranch: 'main' };

test('parses ssh and https urls', () => {
  assert.deepEqual(parseRepoUrl('https://github.com/acme/orders-svc.git'), { host: 'github.com', path: 'acme/orders-svc' });
  assert.deepEqual(parseRepoUrl('https://github.com/acme/orders-svc'), { host: 'github.com', path: 'acme/orders-svc' });
  assert.deepEqual(parseRepoUrl('git@github.com:acme/orders-svc.git'), { host: 'github.com', path: 'acme/orders-svc' });
  assert.deepEqual(parseRepoUrl('git@gitlab.com:group/sub/name.git'), { host: 'gitlab.com', path: 'group/sub/name' });
  assert.deepEqual(parseRepoUrl('ssh://git@git.example.com:2222/group/name.git'), { host: 'git.example.com', path: 'group/name' });
  assert.equal(parseRepoUrl('C:\\repos\\thing'), null);
});

test('hostFor returns adapters of one shape by host', () => {
  const keys = ['name', 'fetchManifest', 'approvals', 'teamMembers', 'prLabelsAndBody', 'createIssue'];
  for (const [host, name] of [['github', 'github'], ['gitlab', 'gitlab'], ['git', 'git']]) {
    const a = hostFor({ id: 'x', url: 'u', host });
    assert.equal(a.name, name);
    assert.deepEqual(Object.keys(a).sort(), [...keys].sort());
  }
  assert.throws(() => hostFor({ id: 'x', url: 'u', host: 'svn' }), /unknown host/);
});

test('github fetchManifest: exact url and headers with token', async () => {
  const fetchImpl = fakeFetch([{ body: JSON.stringify(manifest()) }]);
  const r = await hostFor(ghRepo).fetchManifest(ghRepo, { fetchImpl, token: 'tok' });
  assert.equal(r.ok, true);
  assert.equal(r.manifest.repo.id, 'orders-svc');
  assert.equal(fetchImpl.calls[0].url, 'https://api.github.com/repos/acme/orders-svc/contents/.ontology/manifest.json?ref=main');
  assert.deepEqual(fetchImpl.calls[0].headers, {
    Accept: 'application/vnd.github.raw+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'system-ontology',
    Authorization: 'Bearer tok',
  });
});

test('github fetchManifest: no token means no auth header, no branch means no ref', async () => {
  const fetchImpl = fakeFetch([{ body: JSON.stringify(manifest()) }]);
  const { defaultBranch, ...entry } = ghRepo;
  await hostFor(entry).fetchManifest(entry, { fetchImpl });
  assert.equal(fetchImpl.calls[0].url, 'https://api.github.com/repos/acme/orders-svc/contents/.ontology/manifest.json');
  assert.equal('Authorization' in fetchImpl.calls[0].headers, false);
});

test('github enterprise derives api base from url host; opts.apiBase wins', async () => {
  const entry = { ...ghRepo, url: 'git@ghe.example.com:acme/orders-svc.git' };
  let f = fakeFetch([{ body: JSON.stringify(manifest()) }]);
  await hostFor(entry).fetchManifest(entry, { fetchImpl: f });
  assert.equal(f.calls[0].url, 'https://ghe.example.com/api/v3/repos/acme/orders-svc/contents/.ontology/manifest.json?ref=main');
  f = fakeFetch([{ body: JSON.stringify(manifest()) }]);
  await hostFor(entry).fetchManifest(entry, { fetchImpl: f, apiBase: 'http://localhost:1/api' });
  assert.ok(f.calls[0].url.startsWith('http://localhost:1/api/repos/acme/orders-svc/'));
});

test('github fetchManifest: 404, network error, invalid json, schema violation never throw', async () => {
  const gh = hostFor(ghRepo);
  let r = await gh.fetchManifest(ghRepo, { fetchImpl: fakeFetch([{ status: 404 }]) });
  assert.equal(r.ok, false);
  assert.match(r.error, /404/);

  r = await gh.fetchManifest(ghRepo, { fetchImpl: fakeFetch([new Error('ECONNRESET')]) });
  assert.equal(r.ok, false);
  assert.match(r.error, /ECONNRESET/);

  r = await gh.fetchManifest(ghRepo, { fetchImpl: fakeFetch([{ body: '{nope' }]) });
  assert.equal(r.ok, false);
  assert.match(r.error, /^invalid manifest:/);

  r = await gh.fetchManifest(ghRepo, { fetchImpl: fakeFetch([{ body: '{"schemaVersion":2}' }]) });
  assert.equal(r.ok, false);
  assert.match(r.error, /^invalid manifest: .*schemaVersion/);
});

test('github approvals: latest review wins, commented does not undo approval', async () => {
  const reviews = [
    { user: { login: 'Alice' }, state: 'APPROVED' },
    { user: { login: 'bob' }, state: 'APPROVED' },
    { user: { login: 'bob' }, state: 'CHANGES_REQUESTED' },
    { user: { login: 'carol' }, state: 'CHANGES_REQUESTED' },
    { user: { login: 'carol' }, state: 'APPROVED' },
    { user: { login: 'alice' }, state: 'COMMENTED' },
    { user: { login: 'dave' }, state: 'APPROVED' },
    { user: { login: 'dave' }, state: 'DISMISSED' },
  ];
  const fetchImpl = fakeFetch([json(reviews)]);
  const out = await hostFor(ghRepo).approvals({ repo: ghRepo, number: 7 }, { fetchImpl, token: 't' });
  assert.deepEqual(out.sort(), ['alice', 'carol']);
  assert.equal(fetchImpl.calls[0].url, 'https://api.github.com/repos/acme/orders-svc/pulls/7/reviews?per_page=100');
});

test('github approvals follows Link rel=next', async () => {
  const next = 'https://api.github.com/repos/acme/orders-svc/pulls/7/reviews?per_page=100&page=2';
  let f = fakeFetch([
    json([{ user: { login: 'a' }, state: 'APPROVED' }], { headers: { Link: `<${next}>; rel="next", <${next}>; rel="last"` } }),
    json([{ user: { login: 'b' }, state: 'APPROVED' }]),
  ]);
  assert.deepEqual(await hostFor(ghRepo).approvals({ repo: ghRepo, number: 7 }, { fetchImpl: f }), ['a', 'b']);
  assert.equal(f.calls[1].url, next);
});

test('a cross-origin Link rel=next throws instead of returning a partial list', async () => {
  const f = fakeFetch([
    json([{ user: { login: 'a' }, state: 'APPROVED' }], { headers: { Link: '<https://evil.example/x>; rel="next"' } }),
  ]);
  await assert.rejects(hostFor(ghRepo).approvals({ repo: ghRepo, number: 7 }, { fetchImpl: f, token: 'secret' }), /another origin/);
  assert.equal(f.calls.length, 1);
});

test('github approvals rejects with status on non-2xx', async () => {
  await assert.rejects(
    hostFor(ghRepo).approvals({ repo: ghRepo, number: 7 }, { fetchImpl: fakeFetch([{ status: 403 }]) }),
    /403/,
  );
});

test('github teamMembers: explicit members win; handle paginates and lowercases', async () => {
  const gh = hostFor(ghRepo);
  const noFetch = fakeFetch([]);
  assert.deepEqual(await gh.teamMembers({ id: 't', handle: '@acme/t', members: ['Olivia'] }, { fetchImpl: noFetch }), ['olivia']);
  assert.equal(noFetch.calls.length, 0);

  const next = 'https://api.github.com/orgs/acme/teams/orders/members?per_page=100&page=2';
  const f = fakeFetch([json([{ login: 'Olivia' }], { headers: { Link: `<${next}>; rel="next"` } }), json([{ login: 'Omar' }])]);
  assert.deepEqual(await gh.teamMembers({ id: 'orders', handle: '@acme/orders' }, { fetchImpl: f, token: 't' }), ['olivia', 'omar']);
  assert.equal(f.calls[0].url, 'https://api.github.com/orgs/acme/teams/orders/members?per_page=100');
  assert.equal(f.calls[1].url, next);
});

test('github prLabelsAndBody', async () => {
  const f = fakeFetch([json({ labels: [{ name: 'breaking-ack' }, { name: 'x' }], body: null, user: { login: 'Alice' } })]);
  const r = await hostFor(ghRepo).prLabelsAndBody({ repo: ghRepo, number: 3 }, { fetchImpl: f });
  assert.deepEqual(r, { labels: ['breaking-ack', 'x'], body: '', author: 'alice' });
  assert.equal(f.calls[0].url, 'https://api.github.com/repos/acme/orders-svc/pulls/3');
});

test('gitlab fetchManifest: exact url and PRIVATE-TOKEN header', async () => {
  const fetchImpl = fakeFetch([{ body: JSON.stringify(manifest()) }]);
  const r = await hostFor(glRepo).fetchManifest(glRepo, { fetchImpl, token: 'glpat' });
  assert.equal(r.ok, true);
  assert.equal(fetchImpl.calls[0].url, 'https://gitlab.com/api/v4/projects/acme%2Fsub%2Forders-svc/repository/files/.ontology%2Fmanifest.json/raw?ref=main');
  assert.deepEqual(fetchImpl.calls[0].headers, { 'PRIVATE-TOKEN': 'glpat' });
});

test('gitlab: project overrides url, self-hosted api base from url host, no token no header', async () => {
  const entry = { id: 'x', url: 'git@git.corp.example:ignored/path.git', host: 'gitlab', project: 'team/proj' };
  const f = fakeFetch([{ body: JSON.stringify(manifest()) }]);
  await hostFor(entry).fetchManifest(entry, { fetchImpl: f });
  assert.equal(f.calls[0].url, 'https://git.corp.example/api/v4/projects/team%2Fproj/repository/files/.ontology%2Fmanifest.json/raw');
  assert.deepEqual(f.calls[0].headers, {});
});

test('gitlab fetchManifest 404 maps to ok:false with status', async () => {
  const r = await hostFor(glRepo).fetchManifest(glRepo, { fetchImpl: fakeFetch([{ status: 404 }]) });
  assert.equal(r.ok, false);
  assert.match(r.error, /404/);
});

test('gitlab approvals', async () => {
  const f = fakeFetch([json({ approved_by: [{ user: { username: 'Bob' } }, { user: { username: 'pat' } }] })]);
  const out = await hostFor(glRepo).approvals({ repo: glRepo, number: 12 }, { fetchImpl: f, token: 't' });
  assert.deepEqual(out, ['bob', 'pat']);
  assert.equal(f.calls[0].url, 'https://gitlab.com/api/v4/projects/acme%2Fsub%2Forders-svc/merge_requests/12/approvals');
});

test('gitlab teamMembers: group path encoded, paginated by X-Next-Page and Link', async () => {
  const gl = hostFor(glRepo);
  let f = fakeFetch([json([{ username: 'Ann' }], { headers: { 'X-Next-Page': '2' } }), json([{ username: 'Ben' }], { headers: { 'X-Next-Page': '' } })]);
  assert.deepEqual(await gl.teamMembers({ id: 't', handle: '@group/sub' }, { fetchImpl: f, token: 't' }), ['ann', 'ben']);
  assert.equal(f.calls[0].url, 'https://gitlab.com/api/v4/groups/group%2Fsub/members/all?per_page=100');
  assert.equal(f.calls[1].url, 'https://gitlab.com/api/v4/groups/group%2Fsub/members/all?per_page=100&page=2');

  const next = 'https://gitlab.com/api/v4/groups/group%2Fsub/members/all?per_page=100&page=2';
  f = fakeFetch([json([{ username: 'a' }], { headers: { Link: `<${next}>; rel="next"` } }), json([{ username: 'b' }])]);
  assert.deepEqual(await gl.teamMembers({ id: 't', handle: '@group/sub' }, { fetchImpl: f }), ['a', 'b']);
  assert.equal(f.calls[1].url, next);
});

test('gitlab prLabelsAndBody', async () => {
  const f = fakeFetch([json({ labels: ['a', 'b'], description: 'desc', author: { username: 'Bob' } })]);
  const r = await hostFor(glRepo).prLabelsAndBody({ repo: glRepo, number: 4 }, { fetchImpl: f });
  assert.deepEqual(r, { labels: ['a', 'b'], body: 'desc', author: 'bob' });
  assert.equal(f.calls[0].url, 'https://gitlab.com/api/v4/projects/acme%2Fsub%2Forders-svc/merge_requests/4');
});

test('createIssue runs gh / glab with exact args and returns the last stdout line', async () => {
  const calls = [];
  const execImpl = (cmd, args) => {
    calls.push([cmd, args]);
    return { code: 0, stdout: 'Creating issue\nhttps://example.com/issues/9\n', stderr: '' };
  };
  const gh = await hostFor(ghRepo).createIssue({ repo: ghRepo, title: 'T', body: 'B' }, { execImpl });
  assert.deepEqual(gh, { ok: true, url: 'https://example.com/issues/9' });
  assert.deepEqual(calls[0], ['gh', ['issue', 'create', '--repo', 'acme/orders-svc', '--title', 'T', '--body', 'B']]);

  const gl = await hostFor(glRepo).createIssue({ repo: glRepo, title: 'T', body: 'B' }, { execImpl });
  assert.equal(gl.ok, true);
  assert.deepEqual(calls[1], ['glab', ['issue', 'create', '-R', 'acme/sub/orders-svc', '--title', 'T', '--description', 'B']]);
});

test('createIssue failure paths', async () => {
  const failing = () => ({ code: 1, stdout: '', stderr: 'auth required\n' });
  assert.deepEqual(await hostFor(ghRepo).createIssue({ repo: ghRepo, title: 'T', body: 'B' }, { execImpl: failing }), { ok: false, error: 'auth required' });

  const missing = () => ({ code: -1, stdout: '', stderr: 'spawn gh ENOENT', missing: true });
  assert.deepEqual(await hostFor(ghRepo).createIssue({ repo: ghRepo, title: 'T', body: 'B' }, { execImpl: missing }), { ok: false, error: 'gh not installed' });

  const thrown = () => { throw Object.assign(new Error('spawn glab ENOENT'), { code: 'ENOENT' }); };
  assert.deepEqual(await hostFor(glRepo).createIssue({ repo: glRepo, title: 'T', body: 'B' }, { execImpl: thrown }), { ok: false, error: 'glab not installed' });
});

test('plain git approvals throws HostUnsupportedError', async () => {
  const entry = { id: 'x', url: 'u', host: 'git' };
  const a = hostFor(entry);
  await assert.rejects(a.approvals({ repo: entry, number: 1 }), (e) => e instanceof HostUnsupportedError && /unavailable on plain git/.test(e.message));
  await assert.rejects(a.prLabelsAndBody({ repo: entry, number: 1 }), (e) => e instanceof HostUnsupportedError && /unavailable on plain git/.test(e.message));
  await assert.rejects(a.createIssue({ repo: entry, title: 't', body: 'b' }, {}), (e) => e instanceof HostUnsupportedError && /unavailable on plain git/.test(e.message));
  await assert.rejects(a.teamMembers({ id: 't', handle: '@a/b' }), (e) => e instanceof HostUnsupportedError && /unavailable on plain git/.test(e.message));
  assert.deepEqual(await a.teamMembers({ id: 't', handle: '@a/b', members: ['Zed'] }), ['zed']);
});

const cloneDirs = () => new Set(readdirSync(tmpdir()).filter((n) => n.startsWith('so-clone-')));

test('plain git fetchManifest clones a local repo and removes the temp dir', async () => {
  const src = makeRepo('orders-svc');
  const before = cloneDirs();
  const entry = { id: 'orders-svc', url: src, host: 'git' };
  const r = await hostFor(entry).fetchManifest(entry);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.manifest.repo.id, 'orders-svc');
  assert.deepEqual([...cloneDirs()].filter((d) => !before.has(d)), []);
});

test('plain git fetchManifest honours branch, passes timeout, reports failures', async () => {
  const src = makeRepo('orders-svc');
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: src }).stdout.trim();
  const calls = [];
  const gitImpl = (args, o) => { calls.push({ args, o }); return git(args, o); };
  const entry = { id: 'orders-svc', url: src, host: 'git', defaultBranch: branch };
  const r = await hostFor(entry).fetchManifest(entry, { gitImpl });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(calls[0].args.slice(0, 5), ['clone', '--depth', '1', '--branch', branch]);
  assert.equal(calls[0].o.timeoutMs, 30000);

  const before = cloneDirs();
  const bad = await hostFor(entry).fetchManifest({ ...entry, defaultBranch: 'no-such-branch' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /git clone failed/);

  const empty = makeRepo('does-not-exist');
  const none = await hostFor(entry).fetchManifest({ ...entry, url: empty, defaultBranch: undefined });
  assert.equal(none.ok, false);
  assert.match(none.error, /manifest not found/);
  assert.deepEqual([...cloneDirs()].filter((d) => !before.has(d)), []);
  assert.ok(existsSync(src));
});

const redirect = (location) => ({ status: 302, headers: { Location: location } });

test('cross-origin redirect is refused and the token is never sent there', async () => {
  const f = fakeFetch([redirect('https://evil.example/steal')]);
  const r = await hostFor(glRepo).fetchManifest(glRepo, { fetchImpl: f, token: 'secret' });
  assert.equal(r.ok, false);
  assert.match(r.error, /redirect to another origin refused/);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls.some((c) => c.url.startsWith('https://evil.example')), false);

  const g = fakeFetch([redirect('https://evil.example/steal')]);
  const gr = await hostFor(ghRepo).fetchManifest(ghRepo, { fetchImpl: g, token: 'secret' });
  assert.equal(gr.ok, false);
  assert.equal(g.calls.length, 1);
});

test('same-origin redirect is followed with auth; redirect loops are cut off', async () => {
  const to = 'https://api.github.com/repositories/42/contents/.ontology/manifest.json?ref=main';
  const f = fakeFetch([redirect(to), { body: JSON.stringify(manifest()) }]);
  const r = await hostFor(ghRepo).fetchManifest(ghRepo, { fetchImpl: f, token: 'tok' });
  assert.equal(r.ok, true);
  assert.equal(f.calls[1].url, to);
  assert.equal(f.calls[1].headers.Authorization, 'Bearer tok');

  const loop = fakeFetch(() => redirect('/again'));
  const lr = await hostFor(ghRepo).fetchManifest(ghRepo, { fetchImpl: loop });
  assert.equal(lr.ok, false);
  assert.match(lr.error, /too many redirects/);
});

test('every request asks for manual redirects', async () => {
  const f = fakeFetch([{ body: JSON.stringify(manifest()) }]);
  let init;
  const spy = async (url, i) => { init = i; return f(url, i); };
  await hostFor(ghRepo).fetchManifest(ghRepo, { fetchImpl: spy });
  assert.equal(init.redirect, 'manual');
});

test('token goes only to tokenOrigin: default origins, other hosts unauthenticated', async () => {
  const ghe = { ...ghRepo, url: 'https://ghe.example.com/acme/orders-svc.git' };
  let f = fakeFetch([{ body: JSON.stringify(manifest()) }]);
  await hostFor(ghe).fetchManifest(ghe, { fetchImpl: f, token: 'tok' });
  assert.equal('Authorization' in f.calls[0].headers, false);

  const selfHosted = { ...glRepo, url: 'https://git.corp.example/acme/orders-svc.git' };
  f = fakeFetch([{ body: JSON.stringify(manifest()) }]);
  await hostFor(selfHosted).fetchManifest(selfHosted, { fetchImpl: f, token: 'tok' });
  assert.deepEqual(f.calls[0].headers, {});

  f = fakeFetch([{ body: JSON.stringify(manifest()) }]);
  await hostFor(ghe).fetchManifest(ghe, { fetchImpl: f, token: 'tok', tokenOrigin: 'https://ghe.example.com' });
  assert.equal(f.calls[0].headers.Authorization, 'Bearer tok');

  f = fakeFetch([{ body: JSON.stringify(manifest()) }]);
  await hostFor(selfHosted).fetchManifest(selfHosted, { fetchImpl: f, token: 'tok', tokenOrigin: 'https://git.corp.example' });
  assert.equal(f.calls[0].headers['PRIVATE-TOKEN'], 'tok');

  f = fakeFetch([{ body: JSON.stringify(manifest()) }]);
  await hostFor(glRepo).fetchManifest(glRepo, { fetchImpl: f, token: 'tok' });
  assert.equal(f.calls[0].headers['PRIVATE-TOKEN'], 'tok');
});

test('teamMembers honours repo context and apiBase for GHE and self-hosted GitLab', async () => {
  const ghe = { ...ghRepo, url: 'https://ghe.example.com/acme/orders-svc.git' };
  let f = fakeFetch([json([{ login: 'Zed' }])]);
  const members = await hostFor(ghe).teamMembers({ id: 'o', handle: '@acme/orders' }, { fetchImpl: f, repo: ghe, token: 'tok' });
  assert.deepEqual(members, ['zed']);
  assert.equal(f.calls[0].url, 'https://ghe.example.com/api/v3/orgs/acme/teams/orders/members?per_page=100');
  assert.equal('Authorization' in f.calls[0].headers, false);

  const selfHosted = { ...glRepo, url: 'git@git.corp.example:group/sub/name.git' };
  f = fakeFetch([json([{ username: 'Yan' }])]);
  await hostFor(selfHosted).teamMembers({ id: 'o', handle: '@group/sub' }, { fetchImpl: f, repo: selfHosted, token: 'tok', tokenOrigin: 'https://git.corp.example' });
  assert.equal(f.calls[0].url, 'https://git.corp.example/api/v4/groups/group%2Fsub/members/all?per_page=100');
  assert.equal(f.calls[0].headers['PRIVATE-TOKEN'], 'tok');

  f = fakeFetch([json([{ username: 'Yan' }])]);
  await hostFor(glRepo).teamMembers({ id: 'o', handle: '@g/s' }, { fetchImpl: f, apiBase: 'https://gl.internal/api/v4/' });
  assert.equal(f.calls[0].url, 'https://gl.internal/api/v4/groups/g%2Fs/members/all?per_page=100');
});

test('pagination beyond the page limit throws instead of truncating', async () => {
  const next = 'https://api.github.com/repos/acme/orders-svc/pulls/7/reviews?per_page=100&page=2';
  const f = fakeFetch(() => json([], { headers: { Link: `<${next}>; rel="next"` } }));
  await assert.rejects(hostFor(ghRepo).approvals({ repo: ghRepo, number: 7 }, { fetchImpl: f }), /more than \d+ pages/);
});

test('github repo must be owner/name and numbers must be positive integers', async () => {
  const deep = { ...ghRepo, url: 'https://github.com/acme/sub/orders-svc.git' };
  const r = await hostFor(deep).fetchManifest(deep, { fetchImpl: fakeFetch([]) });
  assert.equal(r.ok, false);
  assert.match(r.error, /owner\/name/);
  const ci = await hostFor(deep).createIssue({ repo: deep, title: 't', body: 'b' }, { execImpl: () => assert.fail('must not run') });
  assert.equal(ci.ok, false);

  const odd = { ...ghRepo, project: 'ac me/or?ders' };
  const f = fakeFetch([{ body: JSON.stringify(manifest()) }]);
  await hostFor(odd).fetchManifest(odd, { fetchImpl: f });
  assert.ok(f.calls[0].url.startsWith('https://api.github.com/repos/ac%20me/or%3Fders/contents/'));

  for (const bad of [0, -1, 1.5, '1/../x', 'abc', null, undefined]) {
    await assert.rejects(hostFor(ghRepo).approvals({ repo: ghRepo, number: bad }, { fetchImpl: fakeFetch([]) }), /positive integer/);
    await assert.rejects(hostFor(glRepo).prLabelsAndBody({ repo: glRepo, number: bad }, { fetchImpl: fakeFetch([]) }), /positive integer/);
  }
  const f2 = fakeFetch([json({ approved_by: [] })]);
  await hostFor(glRepo).approvals({ repo: glRepo, number: '12' }, { fetchImpl: f2 });
  assert.ok(f2.calls[0].url.endsWith('/merge_requests/12/approvals'));
});

test('error response bodies are cancelled', async () => {
  let cancelled = false;
  const body = new ReadableStream({ cancel() { cancelled = true; } });
  const fetchImpl = async () => new Response(body, { status: 500 });
  const r = await hostFor(ghRepo).fetchManifest(ghRepo, { fetchImpl });
  assert.equal(r.ok, false);
  assert.match(r.error, /500/);
  assert.equal(cancelled, true);
});

test('plain git clone disables credential prompts', async () => {
  const src = makeRepo('orders-svc');
  const calls = [];
  const gitImpl = (args, o) => { calls.push(o); return git(args, o); };
  const entry = { id: 'orders-svc', url: src, host: 'git' };
  const r = await hostFor(entry).fetchManifest(entry, { gitImpl });
  assert.equal(r.ok, true, r.error);
  assert.equal(calls[0].env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(calls[0].env.GCM_INTERACTIVE, 'never');
});

test('repoEntryFor prefers the declared host and infers only github.com and gitlab.* from a url', async () => {
  const { repoEntryFor, inferHostFromUrl } = await import('../lib/hosts/index.mjs');
  const snapshot = {
    repoHosts: { declared: { host: 'github', url: 'https://ghe.example.com/acme/declared.git' } },
    repos: { old: { repo: { url: 'git@gitlab.example.com:acme/old.git' } }, ghe: { repo: { url: 'https://github.example.com/acme/ghe.git' } } },
  };
  assert.deepEqual(repoEntryFor(snapshot, 'declared'), { id: 'declared', host: 'github', url: 'https://ghe.example.com/acme/declared.git' });
  assert.deepEqual(repoEntryFor(snapshot, 'old'), { id: 'old', url: 'git@gitlab.example.com:acme/old.git', host: 'gitlab' });
  assert.equal(repoEntryFor(snapshot, 'ghe').host, null, 'a GitHub Enterprise url is not guessed');
  assert.equal(repoEntryFor(snapshot, 'missing'), null);
  assert.equal(repoEntryFor(snapshot, 'missing', { url: 'https://github.com/acme/x.git' }).host, 'github');
  assert.equal(inferHostFromUrl('https://github.com/acme/x'), 'github');
  assert.equal(inferHostFromUrl('https://mygithub.com/acme/x'), null);
  assert.equal(inferHostFromUrl('/local/path'), null);
});
