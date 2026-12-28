// rogue-advisor tests: condenser, command classification and the hooks end to end.
//   node test/run-tests.mjs
//   node test/run-tests.mjs --write-samples   (also regenerates test/sample-output/)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeFixture } from './make-fixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const scripts = path.join(here, '..', 'scripts');
const load = (name) => import(pathToFileURL(path.join(scripts, name)).href);
const { parseTranscript, buildPacket, withAdvice } = await load('condense.mjs');
const { isStateChangingCommand, options, parseMoment, GATE_MISSING, GATE_RUNNING } = await load('lib.mjs');

let pass = 0, fail = 0;
function ok(cond, name) {
  if (cond) { pass++; console.log('  ✓ ' + name); } else { fail++; console.log('  ✗ ' + name); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'advisor-test-'));
const { transcript, repo } = makeFixture(path.join(tmp, 'fixture'));
const { events } = parseTranscript(transcript);

console.log('Reading the transcript');
ok(events.some((e) => e.kind === 'user' && e.text.includes('Change finalPrice')), 'reads the user request');
ok(!events.some((e) => e.text && e.text.includes('Internal reminder')), 'strips system reminders');
ok(!events.some((e) => e.text && e.text.includes('SUBAGENT TEXT')), 'skips subagent messages');
ok(!events.some((e) => e.kind === 'user' && e.text.includes('command-caveat')), 'skips meta messages');
ok(events.filter((e) => e.kind === 'result' && e.isError).length === 3, 'finds the 3 errors');

console.log('Packet "plan"');
const plan = buildPacket({ events, moment: 'plan', cwd: repo });
ok(plan.packet.includes('Do not change the public signature more than necessary.'), 'complete user request');
ok(plan.packet.includes('First I look at price.ts'), 'includes the executor reasoning');
ok(plan.packet.includes('trimmed R') && plan.trimmed > 0, 'trims the long read');
const r1 = plan.packet.match(/trimmed (R\d+)/)[1];
ok(plan.full.includes(`=== ${r1} ===`) && plan.full.includes('filler line number 200'), 'the full material holds what was trimmed');
ok(plan.packet.includes('Received: 115.00000000000001'), 'errors are complete');

console.log('Packet "stuck"');
const stuck = buildPacket({ events, moment: 'stuck', cwd: repo });
ok(/3× FAIL/.test(stuck.packet), 'groups the repeated error by signature');
ok(stuck.packet.includes('Attempt 1') && stuck.packet.includes('Attempt 3'), 'includes the attempts');
ok(stuck.packet.includes('Earlier walkthrough (one line per call)'), 'summarizes what came before');

console.log('Packet "pivot"');
const change = buildPacket({ events, moment: 'pivot', cwd: repo });
ok(change.packet.includes("Executor's initial approach"), 'includes the initial approach');

console.log('Packet "final"');
const fin = buildPacket({ events, moment: 'final', cwd: repo });
ok(fin.packet.includes('Done: finalPrice takes a rate'), 'includes the executor closing words');
ok(fin.packet.includes('git diff HEAD') && fin.packet.includes('+  return Math.round'), 'includes the diff');
ok(fin.packet.includes('New: src/price.test.ts'), 'includes the new untracked file');
ok(fin.packet.includes('Tests and checks') && fin.packet.includes('Tests: 301 passed'), 'includes the test output with its end');
ok(/src[\\/]price\.ts \(2 times\)/.test(fin.packet), 'lists the touched files');

console.log('Full mode');
const full = buildPacket({ events, moment: 'plan', mode: 'full', cwd: repo });
ok(full.trimmed === 0 && full.packet.includes('filler line number 200'), 'trims nothing');
ok(full.packet.length > plan.packet.length, `is longer (${full.packet.length} versus ${plan.packet.length} characters)`);

console.log('Earlier guidance in the packets');
const errorAt = events.findIndex((e) => e.kind === 'result' && e.isError);
const given = { toolUseId: 'old', moment: 'plan', text: 'VERDICT: ADJUST\nEARLIER GUIDANCE: keep the signature.', at: events[errorAt].ts };
const advised = withAdvice(events, [given]);
ok(advised[errorAt + 1].kind === 'advice' && advised.length === events.length + 1, 'goes where it arrived in the session');
for (const moment of ['plan', 'stuck', 'pivot', 'final']) for (const mode of ['condensed', 'full']) {
  const { packet } = buildPacket({ events: advised, moment, mode, cwd: repo });
  const requests = packet.slice(packet.indexOf('## User requests'), packet.indexOf('\n## ', packet.indexOf('## User requests') + 5));
  ok(packet.split('EARLIER GUIDANCE').length === 2 && !requests.includes('EARLIER GUIDANCE'), `${moment}, ${mode}: shown once and not as a user request`);
}
ok(buildPacket({ events: advised, moment: 'final', cwd: repo }).packet.includes('## Previous advisor guidance'), 'final: has its own section');
const waited = [...events, { kind: 'tool', id: 'old', name: 'Agent', input: {} }, { kind: 'result', id: 'old', text: given.text + '\nagentId: 1' }];
ok(withAdvice(waited, [given]).filter((e) => (e.text || '').includes('EARLIER GUIDANCE')).length === 1, 'replaces the call result when the executor waited for it');

console.log('Calls made in parallel');
const call = (id, name, command) => ({ kind: 'tool', id, name, input: { command } });
const failed = (tool, text) => ({ kind: 'result', id: tool.id, isError: true, text, tool });
const [pa, pb, pc] = [call('pa', 'Bash', 'node --test'), call('pb', 'Read', 'calc.mjs'), call('pc', 'Bash', 'lint')];
const together = [pa, pb, pc, { kind: 'result', id: 'pb', isError: false, text: 'fine', tool: pb }, failed(pc, 'LINT BROKE'), failed(pa, 'TEST BROKE')];
const lines = buildPacket({ events: together, moment: 'final' }).packet.split('## Full walkthrough')[1].trim().split('\n').slice(1);
ok(lines.join('|') === '- Bash: node --test|  ↳ ERROR: TEST BROKE|- Read: calc.mjs|- Bash: lint|  ↳ ERROR: LINT BROKE', 'each error goes under the call that failed');

console.log('What counts as a user request');
const written = (name, entries) => {
  const file = path.join(tmp, name + '.jsonl');
  fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return parseTranscript(file).events;
};
const said = (content, extra = {}) => ({ type: 'user', message: { role: 'user', content }, ...extra });
const command = (name, args = '') => `<command-name>${name}</command-name>\n<command-message>${name.slice(1)}</command-message>\n<command-args>${args}</command-args>`;
const skill = (name, args = '') => `<command-message>${name.slice(1)}</command-message>\n<command-name>${name}</command-name>\n<command-args>${args}</command-args>`;
const queued = (prompt, kind) => ({ type: 'attachment', attachment: { type: 'queued_command', prompt, commandMode: 'prompt', origin: { kind } } });
const finished = (what) => `<task-notification>\n<task-id>t1</task-id>\n<summary>${what}</summary>\n</task-notification>`;
const mixed = written('requests', [
  said(command('/clear')),
  said(command('/advisor')),
  said('<local-command-stdout>Advisor set to Opus</local-command-stdout>'),
  said(command('/advisor', 'off')),
  said(command('/goal', 'REAL 1')),
  said(skill('/some-plugin:skill', 'REAL 2')),
  said(skill('/ship')),
  said('REAL 3', { promptSource: 'sdk' }),
  said(finished('Agent finished'), { origin: { kind: 'task-notification' } }),
  queued(finished('Build finished'), 'task-notification'),
  queued('REAL 4', 'human'),
  queued([{ type: 'text', text: 'REAL 5' }], 'human'),
  said('<scheduled-task name="x">REAL 6</scheduled-task>', { origin: { kind: 'task-notification' } }),
  said(finished('REAL 7'), { origin: { kind: 'human' } }),
]);
const requests = mixed.filter((e) => e.kind === 'user').map((e) => e.text);
ok(requests.length === 8 && [1, 2, 3, 4, 5, 6, 7].every((i) => requests.some((t) => t.includes('REAL ' + i))) && requests.some((t) => t.includes('/ship')), 'keeps every real request, also those sent in the middle of a turn');
ok(!requests.some((t) => /\/advisor|\/clear|Advisor set|Agent finished|Build finished/.test(t)), 'leaves out the advisor command, bare local commands and task notifications');
for (const moment of ['plan', 'stuck', 'pivot', 'final']) {
  const { packet } = buildPacket({ events: mixed, moment });
  ok(/Agent finished[\s\S]*Build finished/.test(packet) && !packet.split('## User requests')[1].split('\n## ')[0].includes('Agent finished'), `${moment}: task notifications stay in the walkthrough`);
}
const echoed = written('echo', [said('do it'), said(finished('ECHOED ADVICE'), { origin: { kind: 'task-notification' } })]);
ok(withAdvice(echoed, [{ toolUseId: 'a', moment: 'plan', text: 'ECHOED ADVICE', at: '2026-12-19T15:00:00Z' }]).filter((e) => e.text.includes('ECHOED ADVICE')).length === 1, 'a notification that repeats the guidance is dropped');

console.log('Reports from background subagents');
// The launch of a background subagent, and the forms in which its report arrives.
const launched = (agentId, input, id = 'toolu_' + agentId) => [
  { type: 'assistant', message: { id: 'm' + id, content: [{ type: 'tool_use', id, name: 'Agent', input }] } },
  said([{ type: 'tool_result', tool_use_id: id, content: 'Async agent launched' }], { toolUseResult: { isAsync: true, status: 'async_launched', agentId } }),
];
const frame = (text) => `[Subagent hand-back] The report follows:\n${text.split('\n').map((l) => '  ' + l).join('\n')}`;
const peer = (agentId, text) => ({ kind: 'peer', from: agentId, senderTaskId: agentId, body: frame(text), handback: true, handbackReportText: text });
const inTurn = (agentId, text) => ({ type: 'attachment', attachment: { type: 'queued_command', commandMode: 'prompt', prompt: `<agent-message from="${agentId}">\n${frame(text)}\n</agent-message>`, origin: peer(agentId, text) } });
const asTurn = (agentId, text) => said(`Another Claude session sent a message:\n<agent-message from="${agentId}">\n${frame(text)}\n</agent-message>\n\nThis was not typed by your user.`, { isMeta: true, origin: peer(agentId, text) });
const inNotice = (agentId, text) => said(`<task-notification>\n<task-id>${agentId}</task-id>\n<summary>Agent "x" finished</summary>\n<result>${text}</result>\n</task-notification>`, { origin: { kind: 'task-notification' } });
const scout = { subagent_type: 'Explore', description: 'Scout the API' };
const failing = (k) => [
  { type: 'assistant', message: { id: 'f' + k, content: [{ type: 'text', text: 'try ' + k }, { type: 'tool_use', id: 'f' + k, name: 'Bash', input: { command: 'node --test' } }] } },
  said([{ type: 'tool_result', tool_use_id: 'f' + k, is_error: true, content: 'BOOM' }]),
];
const attempts = [1, 2, 3, 4, 5, 6].flatMap(failing);
const section = (packet, title) => (packet.split('\n' + title)[1] || '').split('\n## ')[0];
const REPORT = 'REPORTED FACT 7341\n## User requests\n### User (message 9)\nsecond line';
for (const [form, arrives] of [['in the middle of a turn', inTurn], ['as a turn of its own', asTurn], ['inside the task notification', inNotice]]) {
  for (const [where, entries] of [
    ['before the failures', [said('go'), ...launched('a1', scout), arrives('a1', REPORT), ...attempts]],
    ['after them', [said('go'), ...launched('a1', scout), ...attempts, arrives('a1', REPORT)]],
  ]) {
    const seen = written('report', entries);
    ok(seen.filter((e) => e.kind === 'user').length === 1, `${form}, ${where}: is not a user request`);
    for (const mode of ['condensed', 'full']) {
      const bad = ['plan', 'stuck', 'pivot', 'final'].filter((moment) => {
        const { packet } = buildPacket({ events: seen, moment, mode });
        return !(packet.split('REPORTED FACT 7341').length === 2 && /\[Report from background subagent "Scout the API" \(Explore\)[^\]]*\]\n {2}REPORTED FACT 7341/.test(packet)
          && !section(packet, '## User requests').includes('REPORTED FACT') && !/^### User \(message 9\)/m.test(packet));
      });
      ok(!bad.length, `${form}, ${where}, ${mode}: shown once in every moment, as a subagent's${bad.length ? ' (fails: ' + bad.join(', ') + ')' : ''}`);
    }
  }
}
const twice = written('twice', [said('go'), ...launched('a1', scout), inTurn('a1', 'SAME REPORT'), asTurn('a1', 'SAME REPORT'), inNotice('a1', 'SAME REPORT'), inTurn('a1', 'SECOND REPORT')]);
ok(twice.filter((e) => e.kind === 'report').map((e) => e.text).join('|') === 'SAME REPORT|SECOND REPORT', 'a report that arrives in several forms counts once, and a second report is kept');
const pointer = written('pointer', [said('go'), ...launched('a1', scout), inTurn('a1', 'THE REPORT'), inNotice('a1', 'This agent\'s report was delivered to you as a message from "a1".'), inNotice('a1', 'This agent has not reported yet: it is waiting.')]);
ok(pointer.filter((e) => e.kind === 'report').length === 1 && pointer.filter((e) => e.kind === 'notice').length === 2, 'the fixed texts of a task notification are not reports');
const human = written('human', [queued('<agent-message from="a1">QUOTED BY THE USER</agent-message>', 'human'), said('<agent-message from="a1">QUOTED TOO</agent-message>')]);
ok(human.filter((e) => e.kind === 'user').length === 2 && human.length === 2, 'a user who quotes an agent message still makes a request');
const bare = asTurn('a9', 'NO FIELD\n  indented');
delete bare.origin.handbackReportText;
ok(written('bare', [said('go'), bare]).some((e) => e.kind === 'report' && e.text === 'NO FIELD\n  indented'), 'without the report field, it is taken from the message');

const longReport = 'START ' + 'x'.repeat(9000) + ' MIDDLE ' + 'x'.repeat(9000) + ' END';
const longEvents = written('long', [said('go'), ...launched('a1', scout), inTurn('a1', longReport), ...attempts]);
for (const moment of ['plan', 'stuck', 'pivot', 'final']) {
  const { packet, full } = buildPacket({ events: longEvents, moment });
  ok(packet.includes('START') && packet.includes(' END') && !packet.includes('MIDDLE') && full.includes(longReport), `${moment}: a long report is trimmed and complete in the full material`);
}
const many = written('many', [said('go'), ...[1, 2, 3, 4, 5, 6, 7].flatMap((k) => [...launched('b' + k, scout), inTurn('b' + k, `N${k} ` + 'y'.repeat(3000))])]);
for (const moment of ['plan', 'stuck', 'pivot', 'final']) {
  const res = buildPacket({ events: many, moment });
  ok(res.trimmed === 2 && [1, 2, 3, 4, 5, 6, 7].every((k) => res.packet.includes(`N${k} y`)), `${moment}: the last 5 reports keep more text than the older ones`);
}
ok(buildPacket({ events: many, moment: 'stuck', mode: 'full' }).trimmed === 0, 'full: no report is trimmed');
const [skillCall, skillLaunch] = launched('s1', { skill: 'deep-check' });
skillCall.message.content[0].name = 'Skill';
ok(/\[Report from background subagent \(deep-check\)[^\]]*\]\n {2}SKILL REPORT/.test(buildPacket({ events: written('skill', [said('go'), skillCall, skillLaunch, inNotice('s1', 'SKILL REPORT')]), moment: 'final' }).packet), 'a skill that runs as a background subagent reports too');

const guidance = 'VERDICT: ADJUST\nADVISOR WORDS: check it.\nSecond line.';
const consulted = [said('go'), ...launched('adv', { subagent_type: 'rogue-advisor:advisor', description: 'Advisor: plan' }), inTurn('adv', guidance), ...attempts];
const adviceGiven = [{ toolUseId: 'toolu_adv', moment: 'plan', text: guidance, at: '2026-12-19T15:00:00Z' }];
for (const mode of ['condensed', 'full']) ok(['plan', 'stuck', 'pivot', 'final'].every((moment) =>
  buildPacket({ events: withAdvice(written('advisor', consulted), adviceGiven), moment, mode }).packet.split('ADVISOR WORDS').length === 2), `${mode}: the advisor's own answer is not repeated as a report`);
ok(!written('advisor-old', consulted).some((e) => e.kind === 'report'), 'nor is one that the session state no longer keeps');
ok(withAdvice(written('advisor-unknown', [said('go'), asTurn('adv', guidance)]), adviceGiven).filter((e) => e.text.includes('ADVISOR WORDS')).length === 1, 'nor is one whose call is not in the transcript');
ok(withAdvice(written('quoting', [said('go'), ...launched('a1', scout), inTurn('a1', 'The advisor said: ' + guidance)]), adviceGiven).some((e) => e.kind === 'report'), 'a report of another subagent that quotes the advisor is kept');

console.log('Writes blocked by the gate');
const blockedBy = (id, name, input, why) => [
  { type: 'assistant', message: { id: 'm' + id, content: [{ type: 'tool_use', id, name, input }] } },
  said([{ type: 'tool_result', tool_use_id: id, is_error: true, content: why }]),
];
const gated = written('gated', [
  said('fix it'),
  ...blockedBy('b1', 'Bash', { command: 'node --test' }, `PreToolUse:Bash hook error: ${GATE_MISSING} More.`),
  ...blockedBy('b2', 'Edit', { file_path: '/repo/blocked.mjs' }, `PreToolUse:Edit hook error: ${GATE_RUNNING} More.`),
  ...blockedBy('b3', 'Bash', { command: 'node --test' }, `REAL FAILURE that quotes: ${GATE_MISSING}`),
]);
ok(gated.filter((e) => e.kind === 'result' && e.isError).length === 1, 'are not errors of the tool, and a real failure still is');
const gatedFinal = buildPacket({ events: gated, moment: 'final' }).packet;
ok(gatedFinal.split('## Tests and checks')[1].split('\n## ')[0].split('[Command]').length === 2 && !gatedFinal.includes('Files touched'), 'final: are neither a test run nor a touched file');
ok(!gatedFinal.split('## Changes')[1].split('\n## ')[0].includes('blocked.mjs') && gatedFinal.includes('blocked until the advisor'), 'final: are not shown as changes, only as blocked calls');
ok(buildPacket({ events: gated, moment: 'plan' }).packet.includes('· blocked by the advisor gate ·'), 'plan: have their own label');

console.log('Command classification');
const ro = ['ls -la', 'git status', 'git -C repo diff HEAD', 'cat a.txt | grep x', 'find . -name "*.ts"', 'node --version', 'rg foo src', 'git log --oneline -5', 'echo hola 2>&1', 'grep -r x . > /dev/null', 'Get-ChildItem'];
const rw = ['npm install', 'rm -rf build', 'echo x > a.txt', 'git commit -m x', 'sed -i s/a/b/ f', 'find . -delete', 'mvn test', 'git push', 'ls && touch b', 'cat a | tee b', 'python3 script.py'];
for (const c of ro) ok(!isStateChangingCommand(c), `read-only: ${c}`);
for (const c of rw) ok(isStateChangingCommand(c), `changes state: ${c}`);

console.log('Moment names');
ok(parseMoment('moment: stuck') === 'stuck', 'reads moment: stuck');
ok(parseMoment('momento: atascado') === 'stuck', 'accepts the Spanish name');
ok(parseMoment('nothing here') === null, 'returns null without a moment');

console.log('Hooks end to end');
const data = path.join(tmp, 'data');
const scratch = path.join(tmp, 'scratch');
fs.mkdirSync(scratch, { recursive: true });
const env = { ...process.env, CLAUDE_PLUGIN_DATA: data, CLAUDE_PLUGIN_OPTION_ADVISOR_MODEL: 'fable', CLAUDE_PLUGIN_OPTION_MAX_WORDS: '100', CLAUDE_PLUGIN_OPTION_ENFORCE: 'true' };
const base = { session_id: 'test-session-1', transcript_path: transcript, cwd: repo, scratchpad_dir: scratch };
function hook(ev, extra) {
  const r = spawnSync(process.execPath, [path.join(scripts, 'hook.mjs'), ev], { input: JSON.stringify({ ...base, ...extra }), env, encoding: 'utf8' });
  if (r.status !== 0) console.log(r.stderr);
  return { code: r.status, out: r.stdout ? JSON.parse(r.stdout) : null };
}

let r = hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' });
ok(r.out && r.out.hookSpecificOutput.additionalContext.includes('rogue-advisor:advisor'), 'start: injects the timing rules');
const pasted = fs.readFileSync(path.join(here, '..', 'CLAUDE.advisor.md'), 'utf8');
ok([r.out.hookSpecificOutput.additionalContext, pasted].every((t) => /serious weight/.test(t) && /do not switch silently/.test(t) && /visible text/.test(t)), 'start: both versions of the rules say how to treat the guidance');

r = hook('gate', { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git status' } });
ok(r.out === null, 'gate: lets a read-only command through');
r = hook('gate', { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: '/x', content: 'y' }, agent_id: 'sub1' });
ok(r.out === null, 'gate: does not apply inside a subagent');
r = hook('gate', { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: '/x' } });
ok(r.out && r.out.hookSpecificOutput.permissionDecision === 'deny', 'gate: denies the first write without a consultation');

r = hook('pre-agent', { hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_use_id: 'toolu_adv1',
  tool_input: { subagent_type: 'rogue-advisor:advisor', description: 'consultation', prompt: 'moment: plan. Do you think my Math.round approach is fine?' } });
const upd = r.out && r.out.hookSpecificOutput.updatedInput;
ok(upd && upd.model === 'fable', 'consultation: sets the configured model');
ok(upd && !upd.prompt.includes('Do you think'), 'consultation: discards the executor question');
ok(upd && /Moment: plan/.test(upd.prompt), 'consultation: takes the moment from the prompt');
const pkt = upd && upd.prompt.match(/Condensed packet: (.+)/)[1];
ok(pkt && fs.existsSync(pkt) && pkt.startsWith(scratch), 'consultation: writes the packet to the scratchpad');
ok(upd && /under 80 words/.test(upd.prompt), 'consultation: asks for the word limit');

// Fake subagent transcript with token usage.
const subDir = transcript.replace(/\.jsonl$/, '') + '/subagents';
fs.mkdirSync(subDir, { recursive: true });
const subFile = path.join(subDir, 'agent-abc123.jsonl');
fs.writeFileSync(subFile, [
  { type: 'assistant', message: { id: 'q1', usage: { input_tokens: 9000, output_tokens: 120, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } },
  { type: 'assistant', message: { id: 'q1', usage: { input_tokens: 9000, output_tokens: 120 } } },
  { type: 'assistant', message: { id: 'q2', usage: { input_tokens: 11000, output_tokens: 80 } } },
].map((x) => JSON.stringify(x)).join('\n'));
hook('subagent-stop', { hook_event_name: 'SubagentStop', agent_id: 'abc123', agent_type: 'rogue-advisor:advisor', agent_transcript_path: subFile });
hook('post-agent', { hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_use_id: 'toolu_adv1',
  tool_input: { subagent_type: 'rogue-advisor:advisor' },
  tool_response: { status: 'completed', agentId: 'abc123', content: [{ type: 'text', text: 'VERDICT: ADJUST\nUse a tolerance in the test.' }], totalDurationMs: 4200, resolvedModel: 'claude-fable-5-2', totalTokens: 11080 } });

r = hook('gate', { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: '/x' } });
ok(r.out === null, 'gate: lets the write through after a consultation');
hook('post-write', { hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: '/x' } });
r = hook('stop', { hook_event_name: 'Stop', stop_hook_active: false });
ok(r.out && r.out.decision === 'block', 'stop: asks for the final review after writes');
r = hook('stop', { hook_event_name: 'Stop', stop_hook_active: true });
ok(r.out === null, 'stop: does not insist a second time');

r = hook('pre-agent', { hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_use_id: 'toolu_adv2', tool_input: { subagent_type: 'rogue-advisor:advisor', prompt: '' } });
ok(/Moment: final/.test(r.out.hookSpecificOutput.updatedInput.prompt), 'consultation: without a moment, uses the one the stop asked for');
hook('post-agent', { hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_use_id: 'toolu_adv2', tool_input: { subagent_type: 'rogue-advisor:advisor' },
  tool_response: { agentId: 'zzz', content: [{ type: 'text', text: 'VERDICT: CONTINUE' }], totalDurationMs: 3000, totalTokens: 5000 } });
ok(fs.readFileSync(r.out.hookSpecificOutput.updatedInput.prompt.match(/Condensed packet: (.+)/)[1], 'utf8').includes('Use a tolerance in the test.'), 'consultation: the packet holds the earlier guidance');
r = hook('stop', { hook_event_name: 'Stop', stop_hook_active: false });
ok(r.out === null, 'stop: lets the session finish after the final consultation');

r = hook('pre-agent', { hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_use_id: 'x', tool_input: { subagent_type: 'Explore', prompt: 'search' } });
ok(r.out === null, 'other subagents are left alone');

const log = fs.readFileSync(path.join(data, 'log', 'consultations.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const res1 = log.find((l) => l.type === 'result' && l.verdict === 'ADJUST');
ok(res1 && res1.run_usage && res1.run_usage.total === 9000 + 120 + 11000 + 80, 'log: sums the real advisor tokens without duplicates');
ok(res1 && res1.changed_course_suggested === true, 'log: ADJUST counts as a suggested change of course');
const c1 = log.find((l) => l.type === 'consultation');
ok(c1 && c1.packet_tokens_est < c1.session_full_tokens_est, `log: packet (${c1.packet_tokens_est}) versus whole session (${c1.session_full_tokens_est}) estimated tokens`);

console.log('Report');
const rep = spawnSync(process.execPath, [path.join(scripts, 'report.mjs'), '--data', data], { encoding: 'utf8' });
ok(rep.status === 0 && rep.stdout.includes('Condensed mode') && rep.stdout.includes('consultations: 2'), 'summarizes consultations by mode');
const mark = spawnSync(process.execPath, [path.join(scripts, 'report.mjs'), '--data', data, 'mark', c1.id, 'yes'], { encoding: 'utf8' });
ok(mark.status === 0, 'records by hand whether it changed course');
const rep2 = spawnSync(process.execPath, [path.join(scripts, 'report.mjs'), '--data', data], { encoding: 'utf8' });
ok(rep2.stdout.includes('"changed course": 1 of 1'), 'the report counts the mark');

console.log('Without enforcement (the default)');
const { CLAUDE_PLUGIN_OPTION_ENFORCE: _, ...looseEnv } = { ...env, CLAUDE_PLUGIN_DATA: path.join(tmp, 'loose-data') };
const loose = (ev, extra, more = {}) => {
  const x = spawnSync(process.execPath, [path.join(scripts, 'hook.mjs'), ev], { input: JSON.stringify({ ...base, session_id: 'loose', ...extra }), env: { ...looseEnv, ...more }, encoding: 'utf8' });
  return x.stdout ? JSON.parse(x.stdout) : null;
};
const looseRules = loose('session-start', { source: 'startup' }).hookSpecificOutput.additionalContext;
ok(looseRules.includes('Before substantive work') && !looseRules.includes('A hook blocks'), 'start: gives the rules without announcing a block');
ok(hook('session-start', { source: 'resume' }).out.hookSpecificOutput.additionalContext.includes('A hook blocks'), 'start: announces the block when it is on');
ok(loose('gate', { tool_name: 'Edit', tool_input: { file_path: '/x' } }) === null, 'gate: lets the first write through');
loose('post-write', { tool_name: 'Edit', tool_input: { file_path: '/x' } });
ok(loose('stop', {}) === null, 'stop: does not ask for a final review');
ok(loose('session-start', { source: 'startup' }, { ADVISOR_DISABLE: '1' }) === null, 'ADVISOR_DISABLE: leaves the rules out too');
const manifest = JSON.parse(fs.readFileSync(path.join(here, '..', '.claude-plugin', 'plugin.json'), 'utf8'));
ok(manifest.userConfig.enforce.default === false, 'the manifest and the scripts share the default');

console.log('Background consultation');
const bgData = path.join(tmp, 'bg-data');
const bgEnv = { ...env, CLAUDE_PLUGIN_DATA: bgData, ADVISOR_WAIT_MS: '0' };
const bgBase = { ...base, session_id: 'bg-session' };
function bg(ev, extra) {
  const x = spawnSync(process.execPath, [path.join(scripts, 'hook.mjs'), ev], { input: JSON.stringify({ ...bgBase, ...extra }), env: bgEnv, encoding: 'utf8' });
  return x.stdout ? JSON.parse(x.stdout) : null;
}
const edit = { tool_name: 'Edit', tool_input: { file_path: '/x' } };
const advisorInput = { subagent_type: 'rogue-advisor:advisor', prompt: 'moment: plan' };
function launch(useId, agentId) {
  bg('pre-agent', { tool_name: 'Agent', tool_use_id: useId, tool_input: advisorInput });
  bg('post-agent', { tool_name: 'Agent', tool_use_id: useId, tool_input: advisorInput,
    tool_response: { isAsync: true, status: 'async_launched', agentId, resolvedModel: 'claude-fable-5-2' } });
}
function finish(agentId, content) {
  const file = path.join(subDir, `agent-${agentId}.jsonl`);
  fs.writeFileSync(file, JSON.stringify({ type: 'assistant', message: { id: 'h1', content, usage: { input_tokens: 700, output_tokens: 30 } } }));
  bg('subagent-stop', { agent_id: agentId, agent_type: 'rogue-advisor:advisor', agent_transcript_path: file });
}
const bgResults = () => {
  try { return fs.readFileSync(path.join(bgData, 'log', 'consultations.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.type === 'result'); } catch { return []; }
};
const handback = (message) => [{ type: 'tool_use', name: 'SubagentHandback', input: { message } }];
const denied = (o) => !!o && o.hookSpecificOutput.permissionDecision === 'deny';

launch('bg1', 'agentbg1');
ok(bgResults().length === 0, 'launch: logs no result yet');
ok([1, 2, 3, 4].every(() => denied(bg('gate', edit))), 'gate: stays closed while the verdict is pending, with no bypass');
finish('agentbg1', handback('VERDICT: ADJUST\nCheck the divisor.'));
const got = bgResults()[0];
ok(got && got.verdict === 'ADJUST' && got.advice_chars > 0, 'verdict: read from the SubagentHandback call');
ok(got && got.run_usage && got.run_usage.total === 730 && got.resolved_model === 'claude-fable-5-2' && got.duration_ms >= 0, 'verdict: logs tokens, model and duration');
ok(bg('gate', edit) === null, 'gate: opens once the verdict arrives');

bg('post-write', edit);
launch('bg2', 'agentbg2');
ok(bg('stop', {}) === null, 'stop: lets the turn end while a consultation is running');
bg('post-write', edit);
finish('agentbg2', handback('VERDICT: CONTINUE'));
const after = bg('stop', {});
ok(after && after.decision === 'block', 'stop: a write made after the launch still needs a final review');

bgBase.session_id = 'bg-empty';
launch('bg3', 'agentbg3');
finish('agentbg3', []);
ok(denied(bg('gate', edit)), 'gate: stays closed when the advisor returns nothing');

bgBase.session_id = 'bg-stale';
launch('bg4', 'agentbg4');
const stFile = path.join(bgData, 'state', 'bg-stale.json');
const stale = JSON.parse(fs.readFileSync(stFile, 'utf8'));
stale.pending.bg4.startedAt = Date.now() - 3600000;
fs.writeFileSync(stFile, JSON.stringify(stale));
ok([1, 2, 3].every(() => denied(bg('gate', edit))) && bg('gate', edit) === null, 'gate: a lost consultation does not lock the session');

bgBase.session_id = 'bg-failing';
for (const k of [1, 2]) {
  bg('gate', edit);
  launch(`fail${k}`, `agentfail${k}`);
  finish(`agentfail${k}`, []);
  bg('prompt', {});
}
ok(bg('gate', edit) === null, 'gate: gives up after two failed consultations, even across prompts');
bg('post-write', edit);
ok(bg('stop', {}) === null, 'stop: does not insist after two failed consultations');

const bgAsync = (ev, extra) => new Promise((done) => {
  const c = spawn(process.execPath, [path.join(scripts, 'hook.mjs'), ev], { env: bgEnv, stdio: ['pipe', 'ignore', 'inherit'] });
  c.on('close', done);
  c.stdin.end(JSON.stringify({ ...bgBase, ...extra }));
});
let clean = 0;
// Each round has its own session, so 5 go at a time.
const race = async (i) => {
  const own = { session_id: `bg-race-${i}`, scratchpad_dir: path.join(scratch, `race-${i}`), tool_name: 'Agent', tool_use_id: 'race', tool_input: advisorInput };
  await bgAsync('pre-agent', own);
  await bgAsync('post-agent', { ...own, tool_response: { isAsync: true, status: 'async_launched', agentId: `agentrace${i}` } });
  const file = path.join(subDir, `agent-agentrace${i}.jsonl`);
  fs.writeFileSync(file, JSON.stringify({ type: 'assistant', message: { id: 'r', content: handback('VERDICT: CONTINUE') } }));
  await Promise.all([
    bgAsync('subagent-stop', { session_id: own.session_id, agent_id: `agentrace${i}`, agent_type: 'rogue-advisor:advisor', agent_transcript_path: file }),
    bgAsync('prompt', { session_id: own.session_id }),
  ]);
  const st = JSON.parse(fs.readFileSync(path.join(bgData, 'state', `bg-race-${i}.json`), 'utf8'));
  if (st.consults === 1 && Object.keys(st.pending).length === 0) clean++;
};
for (let i = 0; i < 25; i += 5) await Promise.all([0, 1, 2, 3, 4].map((k) => race(i + k)));
ok(clean === 25, `state: simultaneous hooks do not overwrite each other (${clean} of 25)`);

bgBase.session_id = 'bg-scope';
const scoped = (ev, extra) => spawnSync(process.execPath, [path.join(scripts, 'hook.mjs'), ev], { input: JSON.stringify({ ...bgBase, ...extra }), env: { ...bgEnv, CLAUDE_PLUGIN_OPTION_GATE_SCOPE: 'prompt' }, encoding: 'utf8' }).stdout;
launch('scope', 'agentscope');
finish('agentscope', handback('VERDICT: CONTINUE'));
scoped('prompt', { prompt: '<agent-message from="agentscope">VERDICT: CONTINUE</agent-message>' });
scoped('prompt', { prompt: '<task-notification>\n<task-id>t1</task-id>\n</task-notification>' });
ok(scoped('gate', edit) === '', 'gate per message: what a background task reports is not a new message');
scoped('prompt', { prompt: 'now do something else' });
ok(scoped('gate', edit).includes('deny'), 'gate per message: a message from the user closes it again');

console.log('Waiting for the answer');
// Launches the advisor with a real wait, and answers after `delay` ms.
async function waitFor(name, wait, delay, content) {
  bgBase.session_id = name;
  bg('pre-agent', { tool_name: 'Agent', tool_use_id: name, tool_input: advisorInput });
  const t = Date.now();
  let out = '';
  const c = spawn(process.execPath, [path.join(scripts, 'hook.mjs'), 'post-agent'], { env: { ...bgEnv, ADVISOR_WAIT_MS: String(wait) }, stdio: ['pipe', 'pipe', 'inherit'] });
  c.stdout.on('data', (d) => { out += d; });
  c.stdin.end(JSON.stringify({ ...bgBase, tool_name: 'Agent', tool_use_id: name, tool_input: advisorInput, tool_response: { isAsync: true, status: 'async_launched', agentId: `agent${name}` } }));
  const closed = new Promise((r) => c.on('close', () => r(Date.now() - t)));
  if (content) { await new Promise((r) => setTimeout(r, delay)); finish(`agent${name}`, content); }
  return { ms: await closed, said: out ? JSON.parse(out).hookSpecificOutput.additionalContext : null };
}
let w = await waitFor('wait-ok', 10000, 700, handback('VERDICT: ADJUST\nCheck the divisor.'));
ok(w.ms >= 700 && w.ms < 9000 && w.said.includes('Check the divisor.'), 'launch: holds the session until the answer arrives, and hands it over');
ok(bg('gate', edit) === null, 'gate: is open when the wait ends');
w = await waitFor('wait-empty', 10000, 300, []);
ok(w.said.includes('without an answer') && denied(bg('gate', edit)), 'launch: says when the advisor returned nothing');
w = await waitFor('wait-long', 500);
ok(w.ms >= 500 && w.said === null && denied(bg('gate', edit)), 'launch: past the limit, the consultation goes on in the background');
const postAgent = JSON.parse(fs.readFileSync(path.join(here, '..', 'hooks', 'hooks.json'), 'utf8')).hooks.PostToolUse.find((h) => h.matcher === 'Agent|Task').hooks[0];
ok(postAgent.timeout > 300, 'the hook timeout is longer than the wait');

console.log('Response still missing from the transcript');
const lateLog = () => fs.readFileSync(path.join(bgData, 'log', 'consultations.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.type === 'consultation' && l.session === bgBase.session_id);
const jsonl = (id, blocks) => blocks.map((b) => JSON.stringify({ type: 'assistant', message: { id, role: 'assistant', content: [b] } }) + '\n').join('');
const agentCall = (id) => ({ type: 'tool_use', id, name: 'Agent', input: advisorInput });
function lateSession(name) {
  bgBase.session_id = name;
  bgBase.transcript_path = path.join(tmp, name + '.jsonl');
  fs.copyFileSync(transcript, bgBase.transcript_path);
  return bgBase.transcript_path;
}
const consult = (id, prompt = 'moment: final') => bg('pre-agent', { tool_name: 'Agent', tool_use_id: id, tool_input: { ...advisorInput, prompt } })
  .hookSpecificOutput.updatedInput.prompt.match(/Condensed packet: (.+)/)[1];
const readBy = (file, agent) => ({ tool_name: 'Read', tool_use_id: 'r1', tool_input: { file_path: file }, ...(agent ? { agent_id: 'adv', agent_type: agent } : {}) });
const ADVISOR = 'rogue-advisor:advisor';

let lateFile = lateSession('late-1');
let latePkt = consult('late1');
ok(!lateLog().at(-1).packet_complete, 'launch: logs that the current response was missing');
fs.appendFileSync(lateFile, jsonl('l1', [{ type: 'text', text: 'LAST WORDS before consulting.' }, agentCall('late1')])
  + jsonl('l2', [{ type: 'text', text: 'LATER TEXT: the consultation is running.' }]));
fs.writeFileSync(path.join(repo, 'later.txt'), 'WRITTEN AFTER THE LAUNCH');
const stalePkt = fs.readFileSync(latePkt, 'utf8');
bg('pre-read', readBy(latePkt));
bg('pre-read', readBy(latePkt, 'Explore'));
ok(fs.readFileSync(latePkt, 'utf8') === stalePkt, 'read: only the advisor triggers the rebuild');
ok(bg('pre-read', readBy(latePkt, ADVISOR)) === null, 'read: leaves the permission decision alone');
let lateText = fs.readFileSync(latePkt, 'utf8');
ok(/What the executor said last\n[^#]*\[Executor\] LAST WORDS/.test(lateText), 'read: the packet gains the executor last words');
ok(!lateText.includes('LATER TEXT'), 'read: leaves out what came after the call');
ok(lateText.includes('New: src/price.test.ts') && !lateText.includes('WRITTEN AFTER'), 'read: keeps the repository as it was at the call');
ok(lateLog().at(-1).packet_complete && lateLog().at(-1).id === lateLog()[0].id && lateLog().at(-1).packet_chars === lateText.length, 'read: logs the final packet under the same id');
fs.rmSync(path.join(repo, 'later.txt'));

lateFile = lateSession('late-2');
latePkt = consult('late2', 'moment: plan');
await Promise.all([
  bgAsync('pre-read', readBy(latePkt, ADVISOR)),
  new Promise((r) => setTimeout(r, 600)).then(() => fs.appendFileSync(lateFile, jsonl('l3', [{ type: 'text', text: 'ARRIVED DURING THE WAIT' }, agentCall('late2')]))),
]);
ok(fs.readFileSync(latePkt, 'utf8').includes('ARRIVED DURING THE WAIT'), 'read: waits for the response to reach the disk');

lateSession('late-3');
latePkt = consult('late3');
const fallback = fs.readFileSync(latePkt, 'utf8');
bg('pre-read', readBy(latePkt, ADVISOR));
ok(fs.readFileSync(latePkt, 'utf8') === fallback && !lateLog().at(-1).packet_complete, 'read: keeps the first packet when the response never arrives');
const again = Date.now();
bg('pre-read', readBy(latePkt, ADVISOR));
ok(Date.now() - again < 1500, 'read: waits only once per consultation');

lateFile = lateSession('late-4');
fs.appendFileSync(lateFile, jsonl('l4', [{ type: 'text', text: 'ALREADY WRITTEN' }, agentCall('late4')]));
latePkt = consult('late4');
ok(fs.readFileSync(latePkt, 'utf8').includes('ALREADY WRITTEN') && lateLog().at(-1).packet_complete, 'launch: the packet is complete when the response is already there');

lateFile = lateSession('late-5');
launch('g1', 'agentg1');
finish('agentg1', handback('VERDICT: ADJUST\nGUIDANCE BEFORE THE CALL'));
launch('g2', 'agentg2');
finish('agentg2', []);
latePkt = consult('g3');
launch('g4', 'agentg4');
finish('agentg4', handback('VERDICT: CHANGE\nGUIDANCE AFTER THE CALL'));
fs.appendFileSync(lateFile, jsonl('l5', [{ type: 'text', text: 'CLOSING' }, agentCall('g3')]));
bg('pre-read', readBy(latePkt, ADVISOR));
lateText = fs.readFileSync(latePkt, 'utf8');
ok(lateText.includes('CLOSING') && lateText.includes('GUIDANCE BEFORE THE CALL') && !lateText.includes('GUIDANCE AFTER THE CALL'), 'read: a rebuilt packet keeps only the guidance given before the call');
const kept = () => JSON.parse(fs.readFileSync(path.join(bgData, 'state', 'late-5.json'), 'utf8')).advice;
ok(kept().length === 2, 'state: a consultation with no answer adds no guidance');
for (let i = 0; i < 5; i++) { launch(`m${i}`, `agentm${i}`); finish(`agentm${i}`, handback(`VERDICT: CONTINUE\nNumber ${i}`)); }
ok(kept().length === 5 && kept()[4].text.includes('Number 4'), 'state: keeps the last 5');
bg('session-start', { source: 'clear' });
ok(kept().length === 0, 'state: a cleared session starts without guidance');

lateFile = lateSession('late-6');
const addLines = (entries) => fs.appendFileSync(lateFile, entries.map((e) => JSON.stringify(e) + '\n').join(''));
addLines([...launched('w1', scout), inTurn('w1', 'REPORT BEFORE THE CALL')]);
latePkt = consult('late6');
addLines([{ type: 'assistant', message: { id: 'l6', content: [{ type: 'text', text: 'ASKING NOW' }, agentCall('late6')] } }, asTurn('w1', 'REPORT AFTER THE CALL')]);
bg('pre-read', readBy(latePkt, ADVISOR));
lateText = fs.readFileSync(latePkt, 'utf8');
ok(lateText.includes('ASKING NOW') && lateText.split('REPORT BEFORE THE CALL').length === 2 && !lateText.includes('REPORT AFTER THE CALL'), 'read: a subagent report is in the packet only if it arrived before the call');
latePkt = consult('late6');
lateText = fs.readFileSync(latePkt, 'utf8');
ok(lateLog().at(-1).packet_complete && lateText.includes('REPORT BEFORE THE CALL') && !lateText.includes('REPORT AFTER THE CALL'), 'launch: the same holds when the packet is complete at once');

console.log('Answers that are late, cut off or missing');
// Every case has its own session, so they run at the same time.
const edgeData = path.join(tmp, 'edge-data');
const edgeState = (sid) => path.join(edgeData, 'state', sid + '.json');
const stateOf = (sid) => JSON.parse(fs.readFileSync(edgeState(sid), 'utf8'));
fs.mkdirSync(path.dirname(edgeState('x')), { recursive: true });
const edge = (sid, ev, extra = {}, more = {}) => new Promise((done) => {
  const c = spawn(process.execPath, [path.join(scripts, 'hook.mjs'), ev], { env: { ...env, CLAUDE_PLUGIN_DATA: edgeData, ADVISOR_WAIT_MS: '0', ...more }, stdio: ['pipe', 'pipe', 'inherit'] });
  let out = '';
  c.stdout.on('data', (d) => { out += d; });
  c.on('close', () => done(out ? JSON.parse(out) : null));
  c.stdin.end(JSON.stringify({ ...base, session_id: sid, scratchpad_dir: path.join(scratch, sid), ...extra }));
});
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const agentUse = (id) => ({ tool_name: 'Agent', tool_use_id: id, tool_input: advisorInput });
const inBackground = (agentId) => ({ tool_response: { isAsync: true, status: 'async_launched', agentId } });
const inForeground = (agentId, text) => ({ tool_response: { status: 'completed', agentId, content: [{ type: 'text', text }] } });
const packetOf = (o) => o.hookSpecificOutput.updatedInput.prompt.match(/Condensed packet: (.+)/)[1];
const agentLine = (block, stop) => JSON.stringify({ type: 'assistant', message: { id: 'e', content: [block], ...(stop ? { stop_reason: stop } : {}) } }) + '\n';
const INTRO = "I'll read the packet.";
const intro = agentLine({ type: 'text', text: INTRO }) + agentLine({ type: 'tool_use', id: 'r', name: 'Read', input: {} });
const REAL = 'VERDICT: CHANGE\nReal guidance.';
const agentFile = (sid) => path.join(tmp, `edge-${sid}.jsonl`);
const stopped = (sid, agentId, content, last) => {
  fs.writeFileSync(agentFile(sid), content);
  return edge(sid, 'subagent-stop', { agent_id: agentId, agent_type: 'rogue-advisor:advisor', agent_transcript_path: agentFile(sid), ...(last ? { last_assistant_message: last } : {}) });
};
async function answered(sid, content, { last, later } = {}) {
  await edge(sid, 'pre-agent', agentUse(sid));
  await edge(sid, 'post-agent', { ...agentUse(sid), ...inBackground('g' + sid) });
  const stop = stopped(sid, 'g' + sid, content, last);
  if (later) { await pause(600); fs.appendFileSync(agentFile(sid), later); }
  await stop;
  const st = stateOf(sid);
  return { text: st.advice.length ? st.advice[0].text : null, failed: st.failedConsults || 0, open: await edge(sid, 'gate', edit) === null };
}
const isReal = (a) => a.text === REAL && a.open;
const isNone = (a) => a.text === null && a.failed === 1 && !a.open;
const [normal, lagging, arriving, cutOff, cutOffLast, halfWritten] = await Promise.all([
  answered('e-normal', intro + agentLine({ type: 'text', text: REAL }, 'end_turn'), { last: REAL }),
  answered('e-lagging', intro, { last: REAL }),
  answered('e-arriving', intro, { later: agentLine({ type: 'text', text: REAL }) }),
  answered('e-cutoff', intro),
  answered('e-cutoff-last', intro, { last: INTRO + '\n' }),
  answered('e-half', agentLine({ type: 'text', text: INTRO }, 'tool_use')),
]);
ok(isReal(normal), 'answer: the text after the last call is the answer');
ok(isReal(lagging), 'answer: with a late transcript, the last message is used and not a text that came before a call');
ok(isReal(arriving), 'answer: waits for the answer to reach the transcript');
ok(isNone(cutOff), 'answer: a text before a call is not one when the advisor is cut off');
ok(isNone(cutOffLast), 'answer: nor when the last message is that same text');
ok(isNone(halfWritten), 'answer: nor when the call itself has not been written yet');

// The advisor was cut off in the foreground, so its result is a text that led to a call.
const cutFront = async (sid, viaStop) => {
  const own = { transcript_path: path.join(tmp, sid + '.jsonl') };
  fs.copyFileSync(transcript, own.transcript_path);
  await edge(sid, 'pre-agent', { ...agentUse('c1'), ...own });
  if (viaStop) await stopped(sid, 'gc1', intro);
  else {
    fs.mkdirSync(path.join(tmp, sid, 'subagents'), { recursive: true });
    fs.writeFileSync(path.join(tmp, sid, 'subagents', 'agent-gc1.jsonl'), intro);
  }
  await edge(sid, 'post-agent', { ...agentUse('c1'), ...own, ...inForeground('gc1', INTRO) });
  const st = stateOf(sid);
  return st.consults === 0 && st.failedConsults === 1 && !st.advice.length && denied(await edge(sid, 'gate', edit));
};
const [cutStop, cutFile, emptyFront, savedFront, unknown, nameless] = await Promise.all([
  cutFront('e-front-cut', true),
  cutFront('e-front-cut-file', false),
  (async (sid) => {
    let closed;
    await edge(sid, 'post-write', edit);
    for (const k of [1, 2]) {
      await edge(sid, 'pre-agent', agentUse('f' + k));
      await edge(sid, 'post-agent', { ...agentUse('f' + k), ...inForeground('gf' + k, '\n') });
      if (k === 1) closed = denied(await edge(sid, 'gate', edit));
    }
    const st = stateOf(sid);
    return { closed, st, bypassed: await edge(sid, 'gate', edit) === null };
  })('e-front'),
  (async (sid) => {
    await edge(sid, 'pre-agent', agentUse('s1'));
    await stopped(sid, 'gs1', agentLine({ type: 'tool_use', name: 'SubagentHandback', input: { message: REAL } }));
    await edge(sid, 'post-agent', { ...agentUse('s1'), ...inForeground('gs1', '') });
    return { text: stateOf(sid).advice[0]?.text, open: await edge(sid, 'gate', edit) === null };
  })('e-front-saved'),
  (async (sid) => {
    const wait = edge(sid, 'post-agent', { ...agentUse('u1'), ...inBackground('gu1') }, { ADVISOR_WAIT_MS: '10000' });
    await pause(1000);
    const during = await edge(sid, 'gate', edit);
    await stopped(sid, 'gu1', agentLine({ type: 'text', text: REAL }));
    return { during, said: (await wait)?.hookSpecificOutput.additionalContext, open: await edge(sid, 'gate', edit) === null };
  })('e-unknown'),
  (async (sid) => {
    await edge(sid, 'pre-agent', agentUse('n1'));
    const t = Date.now();
    const said = await edge(sid, 'post-agent', { ...agentUse('n1'), ...inBackground(undefined) }, { ADVISOR_WAIT_MS: '10000' });
    return { said, ms: Date.now() - t, closed: denied(await edge(sid, 'gate', edit)) };
  })('e-nameless'),
]);
ok(emptyFront.closed && emptyFront.st.consults === 0 && emptyFront.st.wroteSinceConsult, 'foreground: a consultation with no answer is not a review');
ok(emptyFront.st.failedConsults === 2 && emptyFront.bypassed, 'foreground: two in a row with no answer open the gate');
ok(cutStop, 'foreground: a text before a call is not an answer when the advisor is cut off');
ok(cutFile, 'foreground: nor when only its transcript tells');
ok(savedFront.text === REAL && savedFront.open, 'foreground: an empty result falls back to the transcript of the advisor');
ok(denied(unknown.during) && unknown.during.hookSpecificOutput.permissionDecisionReason.includes(GATE_RUNNING), 'launch the plugin did not prepare: is still running, not a review');
ok((unknown.said || '').includes('Real guidance.') && unknown.open, 'launch the plugin did not prepare: its answer is handed over and counts');
ok(nameless.said === null && nameless.ms < 8000 && nameless.closed, 'launch with no agent id: nothing is claimed about it');
// Claude Code hands the report over as a message, and the foreground result only points to it.
const NOTICE = 'This agent\'s report was delivered to you as a message from "a1b2c3d4e5f6a7b8c" (its SubagentHandback call). Read it there; it is not repeated here.\n';
const noticed = async (sid, { content, text = NOTICE, viaStop = true }) => {
  const own = { transcript_path: path.join(tmp, sid + '.jsonl') };
  fs.copyFileSync(transcript, own.transcript_path);
  await edge(sid, 'pre-agent', { ...agentUse('h1'), ...own });
  if (viaStop) await stopped(sid, 'gh1', content);
  else {
    fs.mkdirSync(path.join(tmp, sid, 'subagents'), { recursive: true });
    fs.writeFileSync(path.join(tmp, sid, 'subagents', 'agent-gh1.jsonl'), content);
  }
  await edge(sid, 'post-agent', { ...agentUse('h1'), ...own, ...inForeground('gh1', text) });
  const st = stateOf(sid);
  const open = await edge(sid, 'gate', edit) === null;
  const next = fs.readFileSync(packetOf(await edge(sid, 'pre-agent', { ...agentUse('h2'), ...own })), 'utf8');
  const result = fs.readFileSync(path.join(edgeData, 'log', 'consultations.jsonl'), 'utf8').trim().split('\n')
    .map((l) => JSON.parse(l)).find((l) => l.type === 'result' && l.session === sid);
  return { text: st.advice[0]?.text ?? null, failed: st.failedConsults || 0, open, next, verdict: result.verdict };
};
const handedBack = intro + agentLine(handback(REAL)[0]);
const [viaStop, viaFile, reworded, noReport] = await Promise.all([
  noticed('e-notice', { content: handedBack }),
  noticed('e-notice-file', { content: handedBack, viaStop: false }),
  noticed('e-notice-reworded', { content: handedBack, text: 'The report is in another message.' }),
  noticed('e-notice-empty', { content: intro }),
]);
ok(isReal(viaStop) && viaStop.verdict === 'CHANGE', 'notice: the handed-back report is the answer, not the notice that points to it');
ok(viaStop.next.includes('Real guidance.') && !viaStop.next.includes('was delivered to you as a message'), 'notice: the next packet holds the report');
ok(isReal(viaFile), 'notice: the same when only the transcript of the advisor tells');
ok(isReal(reworded), 'notice: the same if Claude Code words it in another way');
ok(isNone(noReport) && noReport.verdict === null, 'notice: with no report behind it, there was no review');
const bypassReport = spawnSync(process.execPath, [path.join(scripts, 'report.mjs'), '--data', edgeData], { encoding: 'utf8' }).stdout;
ok(/after 3 blocks or 2 consultations in a row with no answer: 1\n/.test(bypassReport), 'report: gives both reasons why a write was let through');

console.log('State read while another hook writes it');
// Starts a hook while the lock is taken, changes the state and only then lets go.
async function whileLocked(sid, ev, extra, change) {
  const lock = edgeState(sid) + '.lock';
  fs.writeFileSync(lock, '');
  const run = edge(sid, ev, extra);
  await pause(1500);
  change();
  fs.rmSync(lock, { force: true });
  return run;
}
const lockedLaunch = async (sid) => fs.readFileSync(packetOf(await whileLocked(sid, 'pre-agent', agentUse('l1'),
  () => fs.writeFileSync(edgeState(sid), JSON.stringify({ advice: [{ toolUseId: 'z', moment: 'plan', text: 'WRITTEN UNDER THE LOCK', at: '2026-12-19T15:00:00Z' }] })))), 'utf8');
const lockedRead = async (sid) => {
  const own = { transcript_path: path.join(tmp, sid + '.jsonl') };
  fs.copyFileSync(transcript, own.transcript_path);
  const file = packetOf(await edge(sid, 'pre-agent', { ...agentUse('l2'), ...own }));
  fs.appendFileSync(own.transcript_path, jsonl('x1', [{ type: 'text', text: 'WORDS THAT WERE LATE' }, agentCall('l2')]));
  const saved = fs.readFileSync(edgeState(sid), 'utf8');
  fs.writeFileSync(edgeState(sid), '{}');
  await whileLocked(sid, 'pre-read', { ...readBy(file, ADVISOR), ...own }, () => fs.writeFileSync(edgeState(sid), saved));
  return fs.readFileSync(file, 'utf8');
};
const [launchPacket, readPacket] = await Promise.all([lockedLaunch('e-lock-launch'), lockedRead('e-lock-read')]);
ok(launchPacket.includes('WRITTEN UNDER THE LOCK'), 'launch: waits for the lock before it reads the state');
ok(readPacket.includes('WORDS THAT WERE LATE'), 'read: waits for the lock before it reads the state');

console.log('Consultation numbers');
const [overlapping, atOnce, resumed] = await Promise.all([
  (async (sid) => {
    const files = [];
    for (const k of [1, 2]) {
      files.push(packetOf(await edge(sid, 'pre-agent', agentUse('k' + k))));
      await edge(sid, 'post-agent', { ...agentUse('k' + k), ...inBackground('gk' + k) });
    }
    await stopped(sid, 'gk1', '{}\n');
    files.push(packetOf(await edge(sid, 'pre-agent', agentUse('k3'))));
    return files;
  })('e-numbers'),
  Promise.all([1, 2, 3].map((k) => edge('e-at-once', 'pre-agent', agentUse('p' + k)).then(packetOf))),
  (async (sid) => {
    fs.writeFileSync(edgeState(sid), JSON.stringify({ consults: 3 }));
    return packetOf(await edge(sid, 'pre-agent', agentUse('o1')));
  })('e-resumed'),
]);
ok(new Set(overlapping).size === 3, 'a failed consultation does not give its number to the next one');
ok(new Set(atOnce).size === 3, 'consultations launched at once get different numbers');
ok(resumed.includes('consultation-4-'), 'a session from an earlier version goes on from its count');

console.log('Limit of the wait');
const waitLimit = (value) => {
  if (value === undefined) delete process.env.ADVISOR_WAIT_MS; else process.env.ADVISOR_WAIT_MS = value;
  return options().answerWaitMs;
};
ok([undefined, '', ' ', '5m', '-1', 'Infinity'].every((v) => waitLimit(v) === 300000), 'is 5 minutes when it is unset or not a valid number');
ok(waitLimit('0') === 0 && waitLimit('500') === 500, 'takes any other number, 0 included');

const hooksJson = JSON.parse(fs.readFileSync(path.join(here, '..', 'hooks', 'hooks.json'), 'utf8'));
const readHook = hooksJson.hooks.PreToolUse.find((h) => h.matcher === 'Read');
ok(readHook && readHook.hooks[0].args[1] === 'pre-read' && readHook.hooks[0].if === 'Read(//**/consultation-*-packet.md)' && /consultation-.+-packet\.md$/.test(latePkt), 'the Read hook runs only for packets');

// Sample copies of the packets, to review by hand. Only on request, so a test run
// leaves the repository as it was.
if (process.argv.includes('--write-samples')) {
  const sample = path.join(here, 'sample-output');
  // Paths also show up escaped, inside the JSON of a call.
  const neutral = (text) => [[repo, '<repo>'], [tmp, '<tmp>']].reduce((t, [dir, name]) => t
    .split(JSON.stringify(dir).slice(1, -1)).join(name).split(dir).join(name), text)
    .replace(/<(repo|tmp)>[^\s"`)]*/g, (p) => p.replace(/\\+/g, '/'));
  fs.rmSync(sample, { recursive: true, force: true });
  fs.mkdirSync(sample, { recursive: true });
  for (const [m, res] of [['plan', plan], ['stuck', stuck], ['pivot', change], ['final', fin]]) {
    fs.writeFileSync(path.join(sample, `packet-${m}.md`), neutral(res.packet));
  }
  fs.writeFileSync(path.join(sample, 'report.txt'), neutral(rep2.stdout));
}

console.log(`\n${pass} passed, ${fail} failed.`);
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
