// Builds a sample transcript shaped like Claude Code's, plus a small git
// repository, to test the condenser and the hooks.
//   node make-fixture.mjs <destination-folder>
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export function makeFixture(dest) {
  fs.rmSync(dest, { recursive: true, force: true });
  const repo = path.join(dest, 'repo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  const g = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: 'ignore' });
  g('init', '-q');
  g('config', 'user.email', 'test@example.com');
  g('config', 'user.name', 'Test');
  fs.writeFileSync(path.join(repo, 'src', 'price.ts'),
    'export function finalPrice(base: number, tax: number): number {\n  return base + tax;\n}\n');
  g('add', '.');
  g('commit', '-q', '-m', 'start');
  // The session's changes: one edit and one new untracked file.
  fs.writeFileSync(path.join(repo, 'src', 'price.ts'),
    'export function finalPrice(base: number, rate: number): number {\n  return Math.round(base * (1 + rate) * 100) / 100;\n}\n');
  fs.writeFileSync(path.join(repo, 'src', 'price.test.ts'),
    "import { finalPrice } from './price';\ntest('applies the rate', () => { expect(finalPrice(100, 0.15)).toBe(115); });\n");

  const longRead = Array.from({ length: 400 }, (_, i) => `${String(i + 1).padStart(4)}\t// filler line number ${i + 1} of the utilities file`).join('\n');
  const err = (n) => `FAIL src/price.test.ts\n  ● applies the rate\n    expect(received).toBe(expected)\n    Expected: 115\n    Received: 115.00000000000001\n      at Object.<anonymous> (src/price.test.ts:2:${40 + n})\nTests: 1 failed, 1 total`;
  const longPass = 'PASS src/price.test.ts\n' + Array.from({ length: 300 }, (_, i) => `  ✓ generated case ${i + 1}`).join('\n') + '\nTests: 301 passed, 301 total';

  let t = Date.parse('2026-12-19T15:00:00Z');
  const ts = () => new Date((t += 5000)).toISOString();
  const lines = [];
  const user = (content, extra = {}) => lines.push({ type: 'user', uuid: 'u' + lines.length, timestamp: ts(), message: { role: 'user', content }, ...extra });
  const asst = (id, blocks, extra = {}) => blocks.forEach((b) => lines.push({ type: 'assistant', uuid: 'a' + lines.length, timestamp: ts(), message: { id, role: 'assistant', content: [b], usage: { input_tokens: 10, output_tokens: 5 } }, ...extra }));
  const result = (id, text, isError = false) => user([{ type: 'tool_result', tool_use_id: id, content: text, is_error: isError }]);

  user('<command-caveat>meta</command-caveat>', { isMeta: true });
  user('Change finalPrice so it takes a rate (0.15 = 15%) instead of a fixed tax, round to 2 decimals and add a test. Do not change the public signature more than necessary.\n<system-reminder>Internal reminder that must not appear</system-reminder>');
  asst('m1', [
    { type: 'thinking', thinking: 'First I look at price.ts and how it is used. I assume the tests use jest.' },
    { type: 'tool_use', id: 'toolu_read01', name: 'Read', input: { file_path: path.join(repo, 'src', 'utils.ts') } },
  ]);
  result('toolu_read01', longRead);
  asst('m2', [{ type: 'tool_use', id: 'toolu_grep01', name: 'Grep', input: { pattern: 'finalPrice', path: repo } }]);
  result('toolu_grep01', 'src/price.ts:1:export function finalPrice');
  // A subagent message (must not appear in the packet).
  lines.push({ type: 'assistant', isSidechain: true, uuid: 'side1', timestamp: ts(), message: { id: 'side', role: 'assistant', content: [{ type: 'text', text: 'SUBAGENT TEXT THAT MUST NOT APPEAR' }] } });
  asst('m3', [
    { type: 'text', text: 'I will change the signature to (base, rate) and round with Math.round.' },
    { type: 'tool_use', id: 'toolu_edit01', name: 'Edit', input: { file_path: path.join(repo, 'src', 'price.ts'), old_string: 'tax', new_string: 'rate' } },
  ]);
  result('toolu_edit01', 'The file has been updated.');
  asst('m4', [{ type: 'tool_use', id: 'toolu_write01', name: 'Write', input: { file_path: path.join(repo, 'src', 'price.test.ts'), content: 'x'.repeat(3000) } }]);
  result('toolu_write01', 'File created successfully.');
  for (let i = 1; i <= 3; i++) {
    asst('m5' + i, [
      { type: 'thinking', thinking: `Attempt ${i}: maybe the problem is precision; I try again.` },
      { type: 'tool_use', id: 'toolu_test0' + i, name: 'Bash', input: { command: 'npx jest src/price.test.ts', description: 'Run the test' } },
    ]);
    result('toolu_test0' + i, err(i), true);
  }
  asst('m6', [
    { type: 'text', text: 'It is a floating point error: I fix the rounding before multiplying.' },
    { type: 'tool_use', id: 'toolu_edit02', name: 'Edit', input: { file_path: path.join(repo, 'src', 'price.ts'), old_string: 'Math.round(base * (1 + rate))', new_string: 'Math.round(base * (1 + rate) * 100) / 100' } },
  ]);
  result('toolu_edit02', 'The file has been updated.');
  asst('m7', [{ type: 'tool_use', id: 'toolu_test04', name: 'Bash', input: { command: 'npx jest', description: 'Run all tests' } }]);
  result('toolu_test04', longPass);
  asst('m8', [{ type: 'text', text: 'Done: finalPrice takes a rate, rounds to 2 decimals and the test passes.' }]);

  const transcript = path.join(dest, 'sample-session.jsonl');
  fs.writeFileSync(transcript, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return { transcript, repo };
}

if (process.argv[2] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const r = makeFixture(path.resolve(process.argv[2]));
  console.log(JSON.stringify(r));
}
