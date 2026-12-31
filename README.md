# rogue-advisor

A replacement for the Claude Code advisor: a reviewer on a stronger model than the main one, consulted at key moments, that returns short guidance. Instead of the whole conversation, it reads a packet that a script condenses for the moment of the consultation.

## What's in it

| Piece | File | What it does |
|---|---|---|
| Subagent | `agents/advisor.md` | Read-only reviewer (Read, Grep, Glob). Answers with `VERDICT: CONTINUE`, `ADJUST` or `CHANGE` and guidance of about 80 words. |
| Rules | injected at session start, or `CLAUDE.advisor.md` | When to consult and how to treat the guidance, adapted from the blocks Anthropic publishes for its advisor tool. |
| Write gate (off by default) | `PreToolUse` hook | Denies the first write of the session (Edit, Write, MultiEdit, NotebookEdit or a state-changing command) until there has been a consultation. |
| Final review (off by default) | `Stop` hook | If there were writes since the last consultation, asks for a `moment: final` consultation before finishing. It asks only once. |
| Condensed packet | `scripts/condense.mjs` | Reads the JSONL transcript and builds the context for the moment, with no model. |
| Log and report | `scripts/report.mjs`, `report` skill | One line per consultation with tokens, moment and verdict, to compare condensed and full mode. |

## How a consultation works

1. The executor calls the Agent tool with `subagent_type: "rogue-advisor:advisor"` and a prompt that only names the moment, such as `moment: plan`.
2. The `PreToolUse` hook on Agent reads the transcript (`transcript_path`, which Claude Code passes to every hook), builds the packet with everything before that call and saves it in the session's scratchpad. Claude Code may not have written the response that makes the call yet. In that case this packet is a fallback, and the hook also saves the state of the repository.
3. The hook replaces the prompt with a fixed one that holds the paths of the packet and of the full material, and sets the configured model. Any question the executor wrote is discarded: the advisor judges the evidence, not the executor's doubt.
4. The advisor reads the packet, opens what was trimmed only when it needs to, and answers. If the packet was a fallback, a `PreToolUse` hook on that first Read rebuilds it, now with the executor's last words, before the Read goes through.
5. The `SubagentStop` and `PostToolUse` hooks log the run's real tokens, its duration and the verdict. When Claude Code runs the advisor in the background, the launch returns with no answer, so the verdict is taken from the advisor's own transcript when it stops. The `PostToolUse` hook holds the session until then, for up to 5 minutes, so the executor gets the guidance in the same turn, as with the original advisor. Past that limit the consultation goes on in the background and its answer arrives later. When Claude Code runs the advisor in the foreground, there is no wait, but the result may only say that the report was delivered as a message. The report is then read from the advisor's transcript too. With the write gate on, writes stay blocked until the first answer arrives. A consultation that ends with no answer does not count as one, and neither does a text that the advisor wrote on its way to a call, such as "I'll read the packet".

When the executor names no moment, the plugin uses the one a hook asked for (plan after a gate block, final after the stop hook) or infers it: no writes yet is plan; 2 or more errors in the last 8 results is stuck; otherwise pivot. Spanish names (`momento: atascado`, `cambio`) are accepted too.

## What the packet holds for each moment

Every packet carries the user's messages in full, also those sent in the middle of a turn, and the errors (up to 6,000 to 8,000 characters). Long outputs are cut to their start and end with a marker `[… trimmed R7 …]`, and the complete text goes to the full-material file under `=== R7 ===`.

Some entries that Claude Code writes as the user are not requests. `/advisor`, other local commands with no arguments and their output are left out. Task notifications go to the walkthrough as background tasks. Calls that the write gate blocked are shown as blocked, not as errors, tests or changes.

| Moment | Content |
|---|---|
| `plan` | Requests, the executor's reasoning, every call with its arguments and the trimmed results. In a long session the oldest part is trimmed harder. |
| `stuck` | Errors grouped by signature, one line per call before the problem, and the detailed history of the attempts. |
| `pivot` | Same as stuck, plus the executor's initial approach after the last request. |
| `final` | The reports of background subagents, the executor's last words, the files touched, `git status`, `git diff HEAD`, the content of new untracked files, the last 3 test or lint runs (with their full ending, where failures are) and recent errors. |

From the second consultation on, every packet also carries the advisor's last 5 answers in this session, as the original advisor would see them: in the walkthrough, where each one arrived, or in a section of their own for `final`. The plugin keeps them in the session state, so a packet built by hand with `condense.mjs` does not have them.

What a background subagent reports back is in every packet, once, labelled with what the subagent was launched for, and never as a user request. `plan` and full mode show it in the walkthrough, where it arrived. `final` has a section for these reports, and so do `stuck` and `pivot` for the ones that came before the problem. The last 5 keep up to 4,000 characters and the older ones 1,000, as does every report in the earlier part of a long session in `plan`; the rest goes to the full material. In 1,164 real sessions with such reports, 80% of the reports fit whole, and the `final` packet grew by about 2,300 estimated tokens at the median.

`test/sample-output/` has packets generated from a sample session, with `node test/run-tests.mjs --write-samples`.

## Requirements

- Claude Code 2.1.271 or later (fixed-option settings need it).
- Node.js 18 or later on the `PATH` (`node.exe` on Windows). The native Claude Code installer does not ship Node, so check with `node --version`.

The scripts are JavaScript modules (`.mjs`) with no dependencies, so they run the same on Windows and Linux and start fast on every hook. The hooks use exec form (`"command": "node"` with `args`), which needs no shell for paths under `${CLAUDE_PLUGIN_ROOT}`.

## Install

From [The Rogue Roadmap catalog](https://github.com/therogueroadmap/marketplace):

```text
/plugin marketplace add therogueroadmap/marketplace
/plugin install rogue-advisor@therogueroadmap
```

To try it from a clone, for one session:

```text
claude --plugin-dir /path/to/rogue-advisor
```

If the built-in advisor is still on, turn it off while you try this one, so there are not two reviewers at once.

## Configuration

The options show up at install time, in `/config` and with `/plugin configure`:

| Option | Values | Default | Purpose |
|---|---|---|---|
| `advisor_model` | `opus`, `fable`, `sonnet` | `opus` | The advisor's model. |
| `packet_mode` | `condensed`, `full` | `condensed` | `full` passes the whole session untrimmed, to measure. |
| `enforce` | on / off | off | Turns on the first-write gate and the final review. |
| `gate_scope` | `session`, `prompt` | `session` | Only with `enforce` on. `prompt` asks for a consultation again after each of your messages. |
| `inject_rules` | on / off | on | Injects the timing rules at the start of each session. |
| `max_words` | 40 to 400 | 100 | Soft limit of the guidance. The advisor is asked for 80% of it, as Anthropic recommends. |

### Choosing the model

The advisor only helps if it is stronger than the executor. Per the subagent docs, an alias in the same family as the main session runs on the same version: if you work with Opus and pick `opus`, the advisor is the same model. With Opus as the main model, pick `fable`. With Sonnet, `opus` is enough. Fable uses far more of your plan than Opus and has its own weekly limit, so check the report after a few tasks.

The hook sets the model on every call, above the subagent's `model` field. If you turned on `CLAUDE_CODE_SUBAGENT_MODEL_FORCE`, that setting wins over the plugin.

### Enforcing the consultation

By default the main model decides when to consult, guided by the rules, as with the original advisor. It can skip a consultation. In a small comparison (two runs of each task in `claude -p`, Opus as the main model), neither this plugin nor the original was consulted for a one-line fix. For two new functions with tests, this one was consulted twice and the original once. Turn on `enforce` if that happens in tasks where a review would have helped.

Its cost is extra consultations in simple tasks. Anthropic's documentation advises against a similar rule as a default for Opus, because it made Opus consult too much when the first action needed no planning. The gate also counts running the tests as a write, so the plan review can happen before the failure has been seen.

### Rules in CLAUDE.md instead of injected

Injection at session start works with no setup. If you prefer the rules in sight, copy `CLAUDE.advisor.md` into the project's `CLAUDE.md` and turn off `inject_rules`, so they are not there twice.

### Turning it off for a while

Start Claude Code with `ADVISOR_DISABLE=1`: no rules are injected and nothing is enforced. The subagent stays available for manual consultations.

To keep the consultations but not hold the session, start Claude Code with `ADVISOR_WAIT_MS=0`. Any other whole number is the limit of the wait in milliseconds, and anything else, such as `5m`, leaves the default of 5 minutes. The hook itself is cut off at 330 seconds.

## Measuring whether the condensed packet pays off

Each consultation writes two lines, or three if its packet was rebuilt, to `log/consultations.jsonl` in the plugin's data folder (`~/.claude/plugins/data/<plugin id>/`):

- At the start: moment, where the moment came from, mode, packet size, estimated tokens of the packet and of the whole session, number of trims, and `packet_complete`, which is `false` when the response that made the call was still missing. A rebuilt packet adds a second line with the same id and `packet_complete: true`, and the report uses that one.
- At the end: verdict, whether it suggested a change of course (ADJUST or CHANGE), the model that ran, duration and the real tokens of the whole advisor run, summed from its own transcript.

The advisor's answer is saved next to the packet, in the session's scratchpad.

Ask Claude for the advisor report, or run it yourself:

```text
node scripts/report.mjs
node scripts/report.mjs list
node scripts/report.mjs mark <id> yes
node scripts/report.mjs --csv > consultations.csv
```

A suggested change is not proof that the advice helped. That is what `mark` is for: after a task, record `yes` or `no` for whether the advice really changed what the executor did.

A fair comparison:

1. Run 5 to 10 normal tasks in `condensed` mode and mark each consultation.
2. Switch `packet_mode` to `full` and run tasks of similar size.
3. Compare real tokens per consultation and the share of consultations that changed course. If condensed costs clearly less and changes course about as often, it pays off.

A small comparison is behind the defaults: 6 advisor runs on Fable over 2 real sessions, cut right before a consultation of the original advisor. Each cell is a single run, so small differences prove nothing.

| | Condensed, 80 words | Full, 80 words | Condensed, 240 words |
|---|---|---|---|
| New input tokens | 24,029 and 21,050 | 91,333 and 34,213 | 24,007 and 21,050 |
| Seconds | 16 and 12 | 31 and 25 | 30 and 20 |
| Share of the packet it read | 100% and 100% | 100% and 22% | 100% and 100% |
| Findings of the original it repeated | 0 of 2 and 2 of 4 | 0 of 2 and 3 of 4 | 0 of 2 and 2 of 4 |

The verdict was ADJUST in all six. Full mode showed no clear advantage for its cost, and in a long session the advisor may read only part of it.

Estimated tokens use about 3.6 characters per token; real tokens come from the usage the API reports.

## What is verified and what is not

Checked against the official Claude Code documentation (hooks, plugins, subagents):

- Every hook receives `transcript_path`, `session_id`, `cwd` and, in recent versions, `scratchpad_dir`.
- `PreToolUse` can deny a call and also rewrite its arguments with `updatedInput`, which is how the plugin changes the prompt and model of the Agent call.
- `Stop` blocks finishing with `decision: "block"`, and `SubagentStop` provides `agent_transcript_path`.
- Plugin options reach the hooks as `CLAUDE_PLUGIN_OPTION_<KEY>`.

Tested: `test/run-tests.mjs` (199 tests) builds a sample transcript and git repository, then checks the four packets, the command classification, the whole hook sequence, background consultations, late transcripts, answers that are late, cut off or missing, earlier guidance, the reports of background subagents and the log report. `claude plugin validate` passes. The whole suite passes on Windows with Node.js 24. It leaves the repository untouched; add `--write-samples` to regenerate `test/sample-output/`.

Run in real sessions, on Windows (the last ones with Claude Code 2.1.358): the first-write gate, the prompt rewrite, plan and final consultations, the wait for their answers within the turn, packets rebuilt when the advisor opens them, the plan guidance in the final packet, the report of a background subagent in the packet, trimmed packets, the pivot moment, consultations that Claude Code runs in the foreground, their answers read from the advisor's transcript, and the log.

Not verified yet:

- **The JSONL transcript format** is not a public API, so a Claude Code update can change it. The reader follows the shape of API messages (text, thinking, tool_use and tool_result blocks) and skips what it does not recognize. In the real sessions reviewed, thinking blocks came empty: the executor's visible text is all the packet holds of its reasoning.
- **Transcript lag**: Claude Code can hold back the response that calls the advisor for as long as the hook on that call runs, so the packet is completed when the advisor opens it. That second hook waits up to 2 seconds. If the response still does not show up, the advisor gets the fallback packet, without the executor's last words, and the log keeps `packet_complete: false`.
- **The filter of the Read hook** (`Read(//**/consultation-*-packet.md)`) keeps Node from starting on every other Read. It was checked on Windows only. If it did not match on another system, fallback packets would not be rebuilt.
- **Only in tests, not in a real session**: a write blocked while a consultation is running, the final review that the stop hook asks for, giving up after 2 failed consultations, the stuck moment, a wait that reaches its limit, and a second consultation to settle a conflict.
- **The wait** relies on Claude Code not going on until the hook ends while the subagent keeps running. Its documentation does not describe that use, so an update can change it. A permission prompt from the advisor during the wait has not been tried.
- **Read permissions**: the packet goes to the session's scratchpad. If your version does not report one, it goes to the plugin's data folder, and the advisor might ask for permission to read it. If so, add the rule `Read(~/.claude/plugins/data/**)`.
- **State-changing commands**: the list of read-only commands is a heuristic. When in doubt, a command counts as a write.

## Differences from the original advisor

- The original also saw the system prompt and tool definitions; this one sees the requests, reasoning, calls and results, plus the code if it opens it.
- No advisor-side cache. The packet is what keeps each consultation cheaper.
- The executor cannot ask it questions in the call, by design: the hook discards that text. To raise a conflict with earlier guidance, the executor states it in its visible response before consulting again, and the packet carries it.
- The original never forces a consultation. This one can, with `enforce` on.
- The write gate applies only to the main session, not inside other subagents.
- If the executor still has not consulted after 3 blocks in a row, or 2 consultations in a row end with no answer, the write goes through and is logged, so the session never locks up.

To condense any real transcript by hand and look at the result:

```text
node scripts/condense.mjs <transcript.jsonl> --moment final --cwd <repo> --out out
```

Transcripts live in `~/.claude/projects/<project-folder>/<session-id>.jsonl`.

Version 0.2.2.

## Status

Experimental. It works in tests and in real sessions, mostly with plan and final consultations. See what is not verified above.

### A first measurement

203 final consultations from one user's real sessions, December 22 to 31, 2026. The advisor asked for changes in 78 of them, and two independent LLM reviewers classified what happened next.

| Outcome | Cases | Of the 78 that asked for changes | Of all 203 |
|---|---|---|---|
| A real defect was fixed, both reviewers agree | 48 | 62% | 24% |
| The defect was important, both agree | 10 | 13% | 5% |
| The defect was important, at least one says so | 23 | 29% | 11% |

- **Where it helped most:** by one reviewer's count, 8 of the 10 important defects were in specs, plans, runbooks or other material written before execution, so they were fixed before being acted on.
- **Agreement:** the reviewers agreed on whether there was a real defect in 95% of the cases, but much less on how important it was. That is why the table gives both counts.
- **Cost:** about 90,000 tokens (mostly cache reads) and 15 seconds per consultation, at the median.

This is an early signal, not proof. There was no comparison group, so whether the final result is better than without the advisor has not been measured. The consultations where the advisor asked for nothing were not checked for missed defects.

## License

MIT
