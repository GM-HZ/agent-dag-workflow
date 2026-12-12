---
name: workflow-builder
description: Find or run published Agent DAG Workflows, author templates, or investigate runs and compare workflow revisions.
---

# Agent DAG Workflow

In a built source checkout, use `node lib/cli.js`. In a consumer project, confirm the local `adw` binary is installed before using `npm exec --no -- adw`. An existing `agent-workflow` on PATH is equivalent. Otherwise use the Host's exposed `workflow_*` tools and their schemas. If neither is available, identify the missing access. When a repeatable task has no specified workflow, search for an existing match before building. Reuse it if its inputs, outputs and effects fit. Resolve ambiguous matches before launch.

Preserve any supplied `--db PATH --authority REF` on workflow commands. Consult `help COMMAND --json` only for unknown options.

Read the reference relevant to the request.

- [Run](references/run.md) to discover, validate inputs against, or invoke a published revision.
- [Author](references/author.md) to create, validate, trial, update, or publish a template.
- [Recover](references/recover.md) to look up a lost response by idempotency key, diagnose, resume, or replay.
- [Evidence](references/evidence.md) to export logs, capture a sample, or compare revisions offline.

Use an exact published revision and its input schema for a launch. Report the real Run ID, status, and relevant result. For changes, report the draft revision and validation findings. Publish, repeat uncertain side effects, or use live replay only within explicit user authorization.

Work within the current Authority and declared dependencies. Keep credentials in the Host, external actions in Host Tool/Agent nodes, and Script nodes restricted to pure JSON. Keep raw run data local unless sharing is requested.
