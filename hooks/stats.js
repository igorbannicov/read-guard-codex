const { entries } = require('./common');

function sum(list, since = 0) {
  // Associate parts with the first denial before selecting a period, so
  // retries and reads crossing midnight do not inflate savings.
  const groups = new Map();
  for (const e of list) {
    const key = JSON.stringify([e.session, e.file]);
    if (e.kind === 'blocked' && !groups.has(key)) groups.set(key, { t: e.t, file: e.file, blocked: e.tokens, parts: 0 });
    else if (e.kind === 'part' && groups.has(key)) groups.get(key).parts += e.tokens;
  }
  return [...groups.values()].filter(g => g.t >= since).reduce((s, g) => ({
    reads: s.reads + 1, blocked: s.blocked + g.blocked, parts: s.parts + g.parts,
    saved: s.saved + Math.max(0, g.blocked - g.parts),
  }), { reads: 0, blocked: 0, parts: 0, saved: 0 });
}

function report(list) {
  if (!list.length) return 'read-guard (Codex): nothing saved yet.';
  const num = n => n.toLocaleString('en-US');
  const row = (label, s) => `${label.padEnd(10)}${String(s.reads).padStart(8)}${num(s.blocked).padStart(14)}` +
    `${num(s.parts).padStart(12)}${num(s.saved).padStart(12)}${String(s.blocked ? Math.round(100 * s.saved / s.blocked) : 0).padStart(6)}%`;
  const output = ['read-guard (Codex): estimated tokens (~4 chars per token)', '',
    `${'Period'.padEnd(10)}${'Denied'.padStart(8)}${'Whole files'.padStart(14)}${'Parts read'.padStart(12)}${'Saved'.padStart(12)}${'Saved'.padStart(7)}`,
    row('Today', sum(list, new Date().setHours(0, 0, 0, 0))),
    row('7 days', sum(list, Date.now() - 7 * 86400000)), row('All time', sum(list)), '', 'Top files'];
  const files = [...new Set(list.map(e => e.file))].map(file => [file, sum(list.filter(e => e.file === file))])
    .sort((a, b) => b[1].saved - a[1].saved).slice(0, 5);
  for (const [file, s] of files) output.push(`  ${num(s.saved).padStart(10)}  ${file}`);
  return output.join('\n');
}

if (require.main === module) console.log(report(entries()));
module.exports = { sum, report };
