// Report on advisor consultations, to compare condensed and full mode.
//
//   node report.mjs                      summary by mode and by moment
//   node report.mjs --csv                one row per consultation, as CSV
//   node report.mjs list                 last 20 consultations with their id
//   node report.mjs mark <id> yes|no     records whether the advice really changed course
//   node report.mjs --log <file>         uses another log
//   node report.mjs --data <dir>         the plugin's data directory (CLAUDE_PLUGIN_DATA)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const argVal = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };

// Bash commands do not receive CLAUDE_PLUGIN_DATA, so the log is searched for.
function findLog() {
  const explicit = argVal('--log');
  if (explicit) return explicit;
  const dataArg = argVal('--data') || process.env.CLAUDE_PLUGIN_DATA;
  if (dataArg && !dataArg.includes('${')) return path.join(dataArg, 'log', 'consultations.jsonl');
  const candidates = [];
  const pluginsData = path.join(os.homedir(), '.claude', 'plugins', 'data');
  try {
    for (const d of fs.readdirSync(pluginsData)) {
      if (/advisor/i.test(d)) candidates.push(path.join(pluginsData, d, 'log', 'consultations.jsonl'));
    }
  } catch { /* no folder */ }
  candidates.push(path.join(os.homedir(), '.claude', 'rogue-advisor-data', 'log', 'consultations.jsonl'));
  const existing = candidates.filter((c) => fs.existsSync(c));
  existing.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  return existing[0] || candidates[0];
}
const file = findLog();
const pos = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--log' || args[i] === '--data') { i++; continue; }
  if (!args[i].startsWith('--')) pos.push(args[i]);
}

function load() {
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const byId = new Map();
  const marks = new Map();
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (o.type === 'consultation') byId.set(o.id, { ...o });
    else if (o.type === 'result' && o.id && byId.has(o.id)) Object.assign(byId.get(o.id), { result: o });
    else if (o.type === 'mark') marks.set(o.id, o.changed_course);
  }
  for (const [id, v] of marks) if (byId.has(id)) byId.get(id).changed_course = v;
  return [...byId.values()];
}

const rows = load();

if (pos[0] === 'mark') {
  const [, id, val] = pos;
  if (!id || !['yes', 'no'].includes(val)) { console.error('Usage: node report.mjs mark <id> yes|no'); process.exit(1); }
  if (!rows.find((r) => r.id === id)) { console.error(`Consultation ${id} not found.`); process.exit(1); }
  fs.appendFileSync(file, JSON.stringify({ type: 'mark', id, changed_course: val === 'yes', ts: new Date().toISOString() }) + '\n');
  console.log(`Recorded: consultation ${id} ${val === 'yes' ? 'did' : 'did not'} change course.`);
  process.exit(0);
}

if (!rows.length) { console.log(`No consultations recorded yet in ${file}.`); process.exit(0); }

const realTokens = (r) => r.result && r.result.run_usage ? r.result.run_usage.total : (r.result ? r.result.final_request_tokens : null);

if (pos[0] === 'list') {
  for (const r of rows.slice(-20)) {
    const v = r.result ? r.result.verdict || '?' : 'no result';
    console.log(`${r.id}  ${r.ts.slice(0, 16)}  ${r.mode.padEnd(9)} ${r.moment.padEnd(6)} packet≈${r.packet_tokens_est}t  real=${realTokens(r) ?? '?'}t  ${v}${r.changed_course === undefined ? '' : (r.changed_course ? '  changed course: yes' : '  changed course: no')}`);
  }
  process.exit(0);
}

if (args.includes('--csv')) {
  const cols = ['id', 'ts', 'session', 'mode', 'moment', 'moment_source', 'packet_tokens_est', 'session_full_tokens_est', 'trimmed_sections', 'real_tokens', 'duration_ms', 'verdict', 'changed_course'];
  console.log(cols.join(','));
  for (const r of rows) {
    const vals = [r.id, r.ts, r.session, r.mode, r.moment, r.moment_source, r.packet_tokens_est, r.session_full_tokens_est, r.trimmed_sections,
      realTokens(r), r.result && r.result.duration_ms, r.result && r.result.verdict, r.changed_course];
    console.log(vals.map((v) => (v === undefined || v === null ? '' : `"${String(v).replace(/"/g, '""')}"`)).join(','));
  }
  process.exit(0);
}

const avg = (xs) => { const v = xs.filter((x) => typeof x === 'number'); return v.length ? Math.round(v.reduce((a, b) => a + b, 0) / v.length) : null; };
const pct = (a, b) => (b ? Math.round((100 * a) / b) + '%' : '—');

function summarize(label, rs) {
  const withRes = rs.filter((r) => r.result);
  const changed = withRes.filter((r) => r.result.verdict && r.result.verdict !== 'CONTINUE').length;
  const marked = rs.filter((r) => r.changed_course !== undefined);
  const markedYes = marked.filter((r) => r.changed_course).length;
  console.log(`\n${label}`);
  console.log(`  consultations: ${rs.length} (with result: ${withRes.length})`);
  console.log(`  estimated packet: ${avg(rs.map((r) => r.packet_tokens_est)) ?? '—'} tokens on average; estimated whole session: ${avg(rs.map((r) => r.session_full_tokens_est)) ?? '—'}`);
  console.log(`  real advisor tokens (whole run): ${avg(rs.map(realTokens)) ?? '—'} on average`);
  console.log(`  average duration: ${avg(withRes.map((r) => r.result.duration_ms)) ?? '—'} ms`);
  console.log(`  verdict ADJUST or CHANGE: ${changed} of ${withRes.length} (${pct(changed, withRes.length)})`);
  console.log(`  marked by hand as "changed course": ${markedYes} of ${marked.length} marked (${pct(markedYes, marked.length)})`);
}

console.log(`Log: ${file}`);
for (const mode of ['condensed', 'full']) {
  const rs = rows.filter((r) => r.mode === mode);
  if (rs.length) summarize(`${mode[0].toUpperCase() + mode.slice(1)} mode`, rs);
}
const byMoment = {};
for (const r of rows) (byMoment[r.moment] = byMoment[r.moment] || []).push(r);
console.log('\nBy moment:');
for (const [m, rs] of Object.entries(byMoment)) {
  console.log(`  ${m.padEnd(6)} ${String(rs.length).padStart(3)} consultations · packet ≈ ${avg(rs.map((r) => r.packet_tokens_est))} tokens · real ≈ ${avg(rs.map(realTokens)) ?? '—'} tokens`);
}
const bypass = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.includes('"gate_bypass"')).length : 0;
if (bypass) console.log(`\nWrites let through without a consultation, after 3 blocks or 2 consultations in a row with no answer: ${bypass}`);
console.log(`\nTo record whether advice changed course: node ${path.basename(process.argv[1])} mark <id> yes|no  (ids from "list")`);
