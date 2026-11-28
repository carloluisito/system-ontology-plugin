export function snapshotLine(ctx) {
  const age = ctx.ageDays === null ? 'age unknown' : `${ctx.ageDays}d old`;
  return `snapshot ${ctx.mapCommit ? ctx.mapCommit.slice(0, 7) : 'unknown'} (${age})${ctx.stale ? ' STALE' : ''}\n`;
}

export const teamLabel = (c) => `${c.repo}${c.service ? ` (${c.service})` : ''}${c.team ? ` ${c.team}` : ''}`;

export function formatReport(r) {
  const lines = [`${r.contractId} (${r.kind}) policy ${r.policy}`];
  if (r.proposed) lines.push('proposed edit (blocked): the file on disk is unchanged');
  lines.push(`classification: ${r.classification}`);
  if (r.error) lines.push(`note: ${r.error}`);
  if (r.changes.length) {
    lines.push('changes:');
    for (const c of r.changes) lines.push(`  ${c.change} ${c.rule} ${c.element}: ${c.detail}`);
  }
  const all = r.allConsumers ?? r.consumers;
  if (r.consumers.length) lines.push('affected consumers:', ...r.consumers.map((c) => `  ${teamLabel(c)}`));
  else lines.push(all.length ? 'affected consumers: none' : 'consumers: none listed');
  if (all.length > r.consumers.length) lines.push('all consumers:', ...all.map((c) => `  ${teamLabel(c)}`));
  return lines.join('\n');
}

export function formatAnswer(a) {
  switch (a.type) {
    case 'consumers': {
      const rows = a.consumers.length ? a.consumers.map((c) => `  ${teamLabel(c)}`) : ['  none'];
      return [`consumers of ${a.element ? `${a.element} (${a.contract})` : a.contract}:`, ...rows].join('\n');
    }
    case 'depends-on': {
      const who = a.subject.service ? `${a.subject.service} (${a.subject.repo})` : a.subject.repo;
      const contracts = a.consumes.map((c) => `  contract ${c.contract}${c.uses ? ` [${c.uses.join(', ')}]` : ''}`);
      const libraries = a.libraries.map((l) => `  library ${l.library ?? `${l.ecosystem}:${l.package}`}`);
      const rows = [...contracts, ...libraries];
      return [`${who} depends on:`, ...(rows.length ? rows : ['  nothing'])].join('\n');
    }
    case 'owners': {
      const what = a.subject.path === undefined ? (a.subject.service ?? a.subject.repo) : `${a.subject.repo}:${a.subject.path}`;
      return `${what} is owned by ${a.owners.join(', ')}`;
    }
    default: {
      const { id, definition, aliases } = a.concept;
      return `${id}: ${definition ?? '(no definition)'}${aliases?.length ? `\naliases: ${aliases.join(', ')}` : ''}`;
    }
  }
}

export function formatPlan(plan) {
  if (!plan.steps.length) return 'no steps: nothing in the working tree needs a plan';
  const lines = [];
  if (plan.compatiblePath) lines.push('compatible path: add the new form, migrate consumers, then remove the old form', '');
  for (const s of plan.steps) {
    lines.push(`${s.n}. ${s.repo} [${s.role}] team ${s.team?.handle ?? 'unknown'} depends-on ${s.dependsOn.length ? s.dependsOn.join(', ') : 'none'}`);
    lines.push(`   ${s.action}`);
    if (s.files.length) lines.push(`   files: ${s.files.join(', ')}`);
  }
  return lines.join('\n');
}

export function formatCiResults({ ok, results }) {
  const header = ['contract', 'classification', 'policy', 'status', 'reason'];
  const rows = results.map((r) => [r.contractId, r.classification ?? '-', r.policy ?? '-', r.status, r.reason]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (cells) => cells.map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i]))).join('  ');
  const body = rows.length ? [line(header), ...rows.map(line)] : ['no contract changes'];
  return [...body, ok ? 'PASS' : 'FAIL'].join('\n');
}
