---
name: stats
description: Show Read Guard's estimated token savings for today, the last 7 days, and all time, plus the top files. Use when the user asks for Read Guard stats or savings.
---

When invoked directly with `$read-guard:stats` or when the user asks for Read Guard stats:

1. Resolve the directory containing this `SKILL.md`. The plugin root is two directories above it.
2. Run the plugin's `hooks/stats.js` with Node.js from that plugin root. Use an absolute path so the command works regardless of the current project directory.
3. Show the script's standard output verbatim in a fenced code block, with no extra commentary.

The report reads the local Read Guard log and already handles a missing or empty log. Do not substitute shell history or infer savings from other sources.
