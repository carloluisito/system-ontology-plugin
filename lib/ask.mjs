import { terms } from './meaning.mjs';
import { matchGlob, toPosix } from './paths.mjs';

const asArray = (v) => (Array.isArray(v) ? v : []);
const lower = (s) => String(s).toLowerCase();
const termKey = (s) => terms(s).join(' ');

const SUPPORTED = 'supported: "consumers of <contract|event>", "what does <repo|service> depend on", "who owns <repo|service|path>", "what is <term>"';

const PATTERNS = [
  { name: 'consumers', re: /^(?:(?:who|what)\s+(?:consumes|uses)|consumers\s+of)\s+(.+)$/i },
  { name: 'depends', re: /^what\s+does\s+(.+?)\s+depend\s+on$/i },
  { name: 'owns', re: /^who\s+owns\s+(.+)$/i },
  { name: 'concept', re: /^what\s+(?:is|are)\s+(?:an?\s+|the\s+)?(.+)$/i },
];

const clean = (s) => s.trim().replace(/^[`'"]+|[`'"?.!]+$/g, '').trim();

function contracts(ctx) {
  const out = [];
  for (const repo of Object.keys(ctx.snapshot.repos ?? {}).sort()) {
    for (const contract of asArray(ctx.snapshot.repos[repo]?.publishes)) out.push({ repo, contract });
  }
  return out;
}

function resolveContractOrEvent(ctx, name) {
  const direct = ctx.index.contract(name);
  if (direct) return { contractId: direct.contract.id };
  const wanted = lower(name.replace(/^event:/i, ''));
  const all = contracts(ctx);
  const byId = all.find(({ contract }) => lower(contract.id) === lower(name));
  if (byId) return { contractId: byId.contract.id };
  for (const { contract } of all) {
    const element = asArray(contract.elements).find((e) => e.startsWith('event:') && lower(e.slice('event:'.length)) === wanted);
    if (element) return { contractId: contract.id, element };
  }
  return null;
}

const consumerRow = (c) => ({ repo: c.repo, ...(c.service !== undefined && { service: c.service }), team: c.team?.handle ?? null });

function askConsumers(ctx, name) {
  const target = resolveContractOrEvent(ctx, name);
  if (!target) return { answer: null, hint: `no contract or event named '${name}'` };
  const consumers = ctx.index.consumersOf(target.contractId, target.element && [target.element]).map(consumerRow);
  return { answer: { type: 'consumers', contract: target.contractId, ...(target.element && { element: target.element }), consumers } };
}

function resolveSubject(ctx, name) {
  const repos = ctx.snapshot.repos ?? {};
  const repo = Object.keys(repos).find((id) => lower(id) === lower(name));
  if (repo) return { repo };
  for (const id of Object.keys(repos).sort()) {
    const service = asArray(repos[id]?.services).find((s) => lower(s.id) === lower(name));
    if (service) return { repo: id, service: service.id };
  }
  return null;
}

function askDepends(ctx, name) {
  const subject = resolveSubject(ctx, name);
  if (!subject) return { answer: null, hint: `no repo or service named '${name}'` };
  const manifest = ctx.snapshot.repos[subject.repo];
  const mine = (e) => subject.service === undefined || e.service === undefined || e.service === subject.service;
  const consumes = asArray(manifest.consumes).filter(mine).map((c) => ({
    contract: ctx.index.contract(c.contract)?.contract.id ?? c.contract,
    ...(c.service !== undefined && { service: c.service }),
    ...(asArray(c.uses).length > 0 && { uses: c.uses }),
  }));
  const libraries = asArray(manifest.dependsOn).filter(mine).map((d) => ({
    ...(d.library !== undefined && { library: d.library }),
    ecosystem: d.ecosystem,
    package: d.package,
    ...(d.service !== undefined && { service: d.service }),
  }));
  return { answer: { type: 'depends-on', subject, consumes, libraries } };
}

function ownersOfPath(manifest, relPath) {
  let owners = [];
  for (const rule of asArray(manifest.owners)) if (matchGlob(rule.pattern, relPath)) owners = asArray(rule.owners);
  return owners;
}

function ownerAnswer(subject, owners, team) {
  return { answer: { type: 'owners', subject, owners, team: team ? { id: team.id, handle: team.handle } : null } };
}

function askOwns(ctx, name) {
  const subject = resolveSubject(ctx, name);
  if (subject) {
    const manifest = ctx.snapshot.repos[subject.repo];
    const owners = subject.service === undefined
      ? asArray(asArray(manifest.owners).filter((o) => o.pattern === '*').at(-1)?.owners)
      : asArray(manifest.services.find((s) => s.id === subject.service)?.owners);
    const team = ctx.index.teamFor(subject.repo, subject.service);
    return ownerAnswer(subject, owners.length ? owners : team ? [team.handle] : [], team);
  }
  const posix = toPosix(name).replace(/^\.\//, '');
  const [head, ...rest] = posix.split('/');
  const otherRepo = rest.length > 0 && Object.keys(ctx.snapshot.repos ?? {}).find((id) => lower(id) === lower(head));
  const repo = otherRepo || ctx.repoId;
  const relPath = otherRepo ? rest.join('/') : posix;
  const manifest = ctx.snapshot.repos?.[repo];
  if (!manifest) return { answer: null, hint: `no repo, service or path named '${name}'` };
  const owners = ownersOfPath(manifest, relPath);
  if (!owners.length) return { answer: null, hint: `no owner rule matches '${relPath}' in ${repo}` };
  const team = asArray(ctx.snapshot.teams).find((t) => lower(t.handle) === lower(owners[0])) ?? null;
  return ownerAnswer({ repo, path: relPath }, owners, team);
}

function askConcept(ctx, name) {
  const wanted = termKey(name);
  const concept = asArray(ctx.snapshot.glossary?.concepts).find(
    (c) => termKey(c.id) === wanted || asArray(c.aliases).some((a) => termKey(a) === wanted),
  );
  if (!concept) return { answer: null, hint: `no glossary concept or alias '${name}'` };
  return { answer: { type: 'concept', concept } };
}

const HANDLERS = { consumers: askConsumers, depends: askDepends, owns: askOwns, concept: askConcept };

/** @returns {{answer: object|null, hint?: string}} */
export function ask(ctx, question) {
  if (!ctx?.snapshot) return { answer: null, hint: 'no map snapshot available' };
  const text = String(question).trim().replace(/\s+/g, ' ').replace(/[?!]+$/, '');
  for (const { name, re } of PATTERNS) {
    const m = re.exec(text);
    if (m) return HANDLERS[name](ctx, clean(m[1]));
  }
  return { answer: null, hint: SUPPORTED };
}
