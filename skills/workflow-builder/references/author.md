# Author a workflow

Translate the request into a concrete input and expected output. Define the goal, input and output schemas, any side effects or approvals, and the expected outcome. Ask when missing information changes behavior or authorization. For a new local project, `adw init [directory]` scaffolds a working example. Use `adw doctor` when the database or Authority is unclear.

- Start with a single `workflow.gm-hz.dev/v1` `WorkflowTemplate`. Discover the relevant node contracts with `adw nodes search QUERY` or `workflow_nodes_list`. Use stable kebab-case IDs, static edges, explicit start/end nodes and branch ports, and fixed subworkflow revisions.
- Declare dependencies in `spec.requires` and in each node's contract. The Host and Authority decide access. Keep opaque connection references in trusted configuration and keep credential values out of templates, inputs, logs and responses.
- Use `core.script@1` for pure JSON mapping, filtering and sorting. Use `core.foreach@1` when each item invokes an external capability or needs separate recovery. Declare `expects` for dynamic Tool/Agent results that feed the graph. Keep external effects and approvals in their Host or approval nodes.

Validate the template and representative inputs. On CLI, `adw validate FILE --input INPUT --strict` fails on validation errors. Check diagnostics even when a command or tool returned successfully. Resolve known structural issues. Review missing capabilities, changed side effects or approvals, and schema changes against the user's request.

Save through the Catalog. For an update, read the current draft, compare the candidate with it, and pass its CAS revision. CLI uses `adw draft get ID`, `adw diff ID FILE`, and `adw draft put FILE --expected REV`. MCP author profile uses `workflow_draft_get`, `workflow_diff`, and `workflow_draft_put`. DSH native uses `workflow_draft_read`, `workflow_diff`, and create, update or import as offered. After a conflict, reread and review the intervening change before updating.

For a new CLI draft, use `adw draft put FILE` without an expected revision. When a trial is requested, run `adw draft test ID --expected REV --input INPUT` against the saved draft. This creates a real Run without publishing. Only add `--allow-live` for explicitly authorized external calls. Compare status and outputs with the example. For a DSH inline trial, read the saved draft and check its revision. Use the unchanged template with `workflow_validate({template, inputs})`, then `workflow_run({template, inputs})` only if valid and authorized. Report it as an inline run. If the chosen Host lacks draft trials, report validation only and do not publish as a workaround.

Publish only on request or explicit confirmation. Pass the exact saved draft revision to `adw publish ID --expected REV` or the Host's publish tool. Finish with the ID, saved revision, validation findings, and material semantic changes.

## Minimal pure transform

Adapt this example to the user's data. Input `{"amounts":[2,3]}` yields `{"total":5}`. For arrays of objects use `sum(mapGet(input.orders, "amount"))`, `len(input.orders)` or `filterEq(input.orders, "approved", true)`. Bind each input to the script and each result through the end node.

```json
{
  "apiVersion": "workflow.gm-hz.dev/v1",
  "kind": "WorkflowTemplate",
  "metadata": {"id":"sum-amounts","name":"Sum amounts"},
  "spec": {
    "requires":[{"kind":"capability","uses":"workflow.script.execute"},{"kind":"script-runtime","uses":"json.expr@1"}],
    "inputSchema":{"type":"object","required":["amounts"],"properties":{"amounts":{"type":"array","items":{"type":"number"}}},"additionalProperties":false},
    "outputSchema":{"type":"object","required":["total"],"properties":{"total":{"type":"number"}},"additionalProperties":false},
    "nodes":[
      {"id":"start","uses":"core.start@1","with":{},"inputs":{}},
      {"id":"calc","uses":"core.script@1","with":{"language":"json.expr@1","source":"{ total: sum(input.amounts) }","maxOperations":10000},"inputs":{"amounts":{"input":{"path":["amounts"]}}}},
      {"id":"end","uses":"core.end@1","with":{},"inputs":{"total":{"output":{"nodeId":"calc","path":["total"]}}}}
    ],
    "edges":[{"id":"to-calc","source":"start","target":"calc"},{"id":"to-end","source":"calc","target":"end"}],
    "outputs":{"total":{"output":{"nodeId":"end","path":["total"]}}},
    "policies":{"maxConcurrentNodes":1,"maxNodeRuns":8,"maxDurationMs":5000,"maxOutputBytes":10000}
  }
}
```
