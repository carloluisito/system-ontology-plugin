const DEFAULT_POLICY = 'breaking-needs-consumer-ack';

const own = (obj, key) => obj != null && Object.hasOwn(obj, key);
const asArray = (v) => (Array.isArray(v) ? v : []);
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

function contractTables(manifests) {
  const current = new Map();
  const toCurrent = new Map();
  for (const repo of repoIds(manifests)) {
    for (const contract of asArray(manifests[repo]?.publishes)) {
      if (!current.has(contract.id)) current.set(contract.id, { contract, repo });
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
    for (const library of asArray(manifests[repo]?.libraries)) {
      const entry = { library, repo };
      if (!byId.has(library.id)) byId.set(library.id, entry);
      for (const pkg of asArray(library.packages)) {
        const key = pkgKey(pkg.ecosystem, pkg.name);
        if (!byPackage.has(key)) byPackage.set(key, entry);
      }
    }
  }
  return { byId, byPackage };
}

function libraryContracts(manifests, { library, repo }) {
  if (!library.apiFile) return [];
  return asArray(manifests[repo]?.publishes).filter(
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
    for (const c of asArray(manifest?.consumes)) {
      const id = current.has(c.contract) ? c.contract : (toCurrent.get(c.contract) ?? c.contract);
      const entry = { repo };
      if (c.service !== undefined) entry.service = c.service;
      if (!wholeContract(c.uses)) entry.uses = [...c.uses];
      push(id, entry);
    }

    for (const dep of asArray(manifest?.dependsOn)) {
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
  const teams = asArray(snapshot.teams);
  const { current, toCurrent } = contractTables(repos);
  const libs = libraryTables(repos);
  const consumerIndex = snapshot.consumerIndex ?? buildConsumerIndex(repos);
  const policies = asArray(snapshot.rules?.policies);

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
    return asArray(repos[repoId].publishes).find((c) => asArray(c.sources).includes(relPath)) ?? null;
  }

  function teamFor(repoId, service) {
    if (!own(repos, repoId)) return null;
    const manifest = repos[repoId];
    if (service !== undefined) {
      const svc = asArray(manifest.services).find((s) => s.id === service);
      const team = firstTeam(svc?.owners);
      if (team) return team;
    }
    const star = asArray(manifest.owners).filter((o) => o.pattern === '*');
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
      for (const dep of asArray(repos[repo]?.dependsOn)) {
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
