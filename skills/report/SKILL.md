---
name: report
description: Shows the report of advisor consultations (tokens, verdicts, condensed versus full mode) or records whether a piece of advice changed course. Use it when the user asks for the advisor report, its metrics, or to mark a consultation.
---

Run the report script with Bash and show its output to the user as it is, without summarizing it:

- Summary: `node "${CLAUDE_PLUGIN_ROOT}/scripts/report.mjs" --data "${CLAUDE_PLUGIN_DATA}"`
- Last consultations with their id: `node "${CLAUDE_PLUGIN_ROOT}/scripts/report.mjs" --data "${CLAUDE_PLUGIN_DATA}" list`
- CSV: `node "${CLAUDE_PLUGIN_ROOT}/scripts/report.mjs" --data "${CLAUDE_PLUGIN_DATA}" --csv`
- Record whether advice changed course, only when the user gives the id and the answer: `node "${CLAUDE_PLUGIN_ROOT}/scripts/report.mjs" --data "${CLAUDE_PLUGIN_DATA}" mark <id> yes|no`

If the user does not say what they want, show the summary.
