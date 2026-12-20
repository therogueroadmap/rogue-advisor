## Advisor

The `rogue-advisor:advisor` subagent is a read-only reviewer on a stronger model. It sees the session condensed by a script; it is not asked questions.

Call the advisor BEFORE substantive work: before writing, before committing to an interpretation, before building on an assumption. If the task requires orientation first (finding files, fetching a source, seeing what is there), do that, then call the advisor. Orientation is not substantive work; writing, editing and declaring an answer are.

Also call the advisor:
- When you believe the task is complete. BEFORE this call, make the deliverable durable: write the file, save the result, commit the change. If the session ends during the call, a durable result persists and an unwritten one does not.
- When stuck: errors recurring, an approach not converging, results that do not fit.
- When considering a change of approach.

On tasks longer than a few steps, call the advisor at least once before committing to an approach and once before declaring done. On short reactive tasks, where the next action is dictated by the output you just read, you do not need to keep calling.

How to call it: the Agent tool with `subagent_type: "rogue-advisor:advisor"` and a prompt that contains only the moment: `moment: plan`, `moment: stuck`, `moment: pivot` or `moment: final`.
