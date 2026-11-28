const DEFAULT_POLICY = 'breaking-needs-consumer-ack';

const own = (obj, key) => obj != null && Object.hasOwn(obj, key);
const asArray = (v) => (Array.isArray(v) ? v : []);
const isObject = (v) => v !== null && typeof v === 'object';
// Entries are read property by property; a malformed null or scalar entry must not break the whole index.
const asObjects = (v) => asArray(v).filter(isObject);
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const wholeContract = (uses) => !Array.isArray(uses) || uses.length === 0;
const pkgKey = (ecosystem, name) => `${ecosystem}\u0000${name}`;

// defineProperty so a user-controlled key like "__proto__" becomes an own entry, not a prototype write.
function setOwn(obj, key, value) {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

function repoIds(manifests) {
  return Object.keys(manifests ?? {}).sort(byText);
}

const ownsId = (repo, id) => typeof id === 'string' && id.startsWith(`${repo}/`);

/**
 * Why a manifest may not stand for repo `repoId`, or null. A manifest naming another repo, or publishing a
 * contract id outside `<repoId>/`, could shadow another repo's contracts and their policies.
 */
export function manifestIdentityProblem(manifest, repoId) {
  if (manifest?.repo?.id !== repoId) return `manifest repo.id '${manifest?.repo?.id}' does not match '${repoId}'`;
  const foreign = asObjects(manifest.publishes).map((c) => c.id).filter((id) => !ownsId(repoId, id));
  return foreign.length ? `manifest publishes ${foreign.map((id) => `'${id}'`).join(', ')} outside '${repoId}/'` : null;
}

function contractTables(manifests) {
  const current = new Map();
  const toCurrent = new Map();
  // Owned ids first, so an older snapshot with a foreign id cannot shadow the real publisher.
  for (const owned of [true, false]) {
    for (const repo of repoIds(manifests)) {
      for (const contract of asObjects(manifests[repo]?.publishes)) {
        if (ownsId(repo, contract.id) === owned && !current.has(contract.id)) current.set(contract.id, { contract, repo });
      }
    }
  }
  for (const { contract } of current.values()) {
    for (const former of asArray(contract.formerly)) {
      if (!current.has(former) && !toCurrent.has(former)) toCurrent.set(former, contract.id);
    }
  }
  return { current, toCurrent };
}

function libraryTables(manifests) {
  const byId = new Map();
  const byPackage = new Map();
  for (const repo of repoIds(manifests)) {
    for (const library of asObjects(manifests[repo]?.libraries)) {
      const entry = { library, repo };
      if (!byId.has(library.id)) byId.set(library.id, entry);
      for (const pkg of asObjects(library.packages)) {
        const key = pkgKey(pkg.ecosystem, pkg.name);
        if (!byPackage.has(key)) byPackage.set(key, entry);
      }
    }
  }
  return { byId, byPackage };
}

/** The lib-api contracts published from `library`'s api file in `repo`. */
export function libraryContracts(manifests, { library, repo }) {
  if (!library.apiFile) return [];
  return asObjects(manifests[repo]?.publishes).filter(
    (c) => c.kind === 'lib-api' && asArray(c.sources).includes(library.apiFile),
  );
}

export const consumerRow = (c) => ({ repo: c.repo, ...(c.service !== undefined && { service: c.service }), team: c.team?.handle ?? null });

export function buildConsumerIndex(manifests) {
  const { current, toCurrent } = contractTables(manifests);
  const libs = libraryTables(manifests);
  const entries = new Map();

  const push = (contractId, entry) => {
    if (!entries.has(contractId)) entries.set(contractId, []);
    entries.get(contractId).push(entry);
  };

  for (const repo of repoIds(manifests)) {
    const manifest = manifests[repo];
    for (const c of asObjects(manifest?.consumes)) {
      const id = current.has(c.contract) ? c.contract : (toCurrent.get(c.contract) ?? c.contract);
      const entry = { repo };
      if (c.service !== undefined) entry.service = c.service;
      if (!wholeContract(c.uses)) entry.uses = [...c.uses];
      push(id, entry);
    }

    for (const dep of asObjects(manifest?.dependsOn)) {
      const hit =
        (dep.library !== undefined && libs.byId.get(dep.library)) || libs.byPackage.get(pkgKey(dep.ecosystem, dep.package));
      if (!hit || hit.repo === repo) continue;
      for (const contract of libraryContracts(manifests, hit)) {
        const existing = (entries.get(contract.id) ?? []).find((e) => e.repo === repo && e.service === dep.service);
        if (existing) delete existing.uses;
        else {
          const entry = { repo };
          if (dep.service !== undefined) entry.service = dep.service;
          push(contract.id, entry);
        }
      }
    }
  }

  const index = {};
  for (const id of [...entries.keys()].sort(byText)) {
    const list = entries.get(id).sort((a, b) => byText(a.repo, b.repo) || byText(a.service ?? '', b.service ?? ''));
    setOwn(index, id, list);
  }
  return index;
}

export function buildIndex(snapshot) {
  const repos = snapshot.repos ?? {};
  const teams = asObjects(snapshot.teams);
  const { current, toCurrent } = contractTables(repos);
  const libs = libraryTables(repos);
  const consumerIndex = snapshot.consumerIndex ?? buildConsumerIndex(repos);
  const policies = asObjects(snapshot.rules?.policies);

  const resolveId = (id) => (current.has(id) ? id : (toCurrent.get(id) ?? null));
  const teamByHandle = (handle) => {
    const wanted = String(handle).toLowerCase();
    return teams.find((t) => String(t.handle).toLowerCase() === wanted) ?? null;
  };
  const firstTeam = (owners) => {
    for (const owner of asArray(owners)) {
      const team = teamByHandle(owner);
      if (team) return team;
    }
    return null;
  };

  function contract(id) {
    const resolved = resolveId(id);
    return resolved === null ? null : current.get(resolved);
  }

  function contractForSource(repoId, relPath) {
    if (!own(repos, repoId)) return null;
    return asObjects(repos[repoId].publishes).find((c) => asArray(c.sources).includes(relPath)) ?? null;
  }

  function teamFor(repoId, service) {
    if (!own(repos, repoId)) return null;
    const manifest = repos[repoId];
    if (service !== undefined) {
      const svc = asObjects(manifest.services).find((s) => s.id === service);
      const team = firstTeam(svc?.owners);
      if (team) return team;
    }
    const star = asObjects(manifest.owners).filter((o) => o.pattern === '*');
    return star.length ? firstTeam(star[star.length - 1].owners) : null;
  }

  function consumersOf(contractId, affected) {
    const resolved = resolveId(contractId) ?? contractId;
    if (!own(consumerIndex, resolved)) return [];
    const wanted = affected === undefined ? null : new Set(affected);
    return consumerIndex[resolved]
      .filter((c) => wanted === null || wholeContract(c.uses) || c.uses.some((u) => wanted.has(u)))
      .map((c) => ({ repo: c.repo, service: c.service, uses: c.uses, team: teamFor(c.repo, c.service) }));
  }

  function dependentsOfLibrary(libraryId) {
    const owner = libs.byId.get(libraryId);
    if (!owner) return [];
    const out = [];
    for (const repo of repoIds(repos)) {
      if (repo === owner.repo) continue;
      for (const dep of asObjects(repos[repo]?.dependsOn)) {
        const hit = (dep.library !== undefined && libs.byId.get(dep.library)) || libs.byPackage.get(pkgKey(dep.ecosystem, dep.package));
        if (hit?.library.id !== libraryId) continue;
        if (out.some((e) => e.repo === repo && e.service === dep.service)) continue;
        out.push({ repo, service: dep.service, team: teamFor(repo, dep.service) });
      }
    }
    return out.sort((a, b) => byText(a.repo, b.repo) || byText(a.service ?? '', b.service ?? ''));
  }

  function policyFor(contractId) {
    const resolved = resolveId(contractId) ?? contractId;
    let override = null;
    for (const rule of policies) {
      if ((resolveId(rule.contract) ?? rule.contract) === resolved) override = rule.policy;
    }
    return override ?? contract(contractId)?.contract.policy ?? DEFAULT_POLICY;
  }

  return {
    contract,
    contractForSource,
    consumersOf,
    dependentsOfLibrary,
    teamFor,
    policyFor,
    libraryById: (id) => libs.byId.get(id)?.library ?? null,
    libraryForPackage: (ecosystem, name) => libs.byPackage.get(pkgKey(ecosystem, name))?.library ?? null,
    libraryRepo: (libId) => libs.byId.get(libId)?.repo ?? null,
  };
}
