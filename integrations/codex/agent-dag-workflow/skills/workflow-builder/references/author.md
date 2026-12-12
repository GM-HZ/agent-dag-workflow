# Author a workflow

Define the goal, input and output schemas, any side effects or approvals, and the expected outcome. Ask when missing information changes behavior or authorization. For a new local project, `adw init [directory]` scaffolds a working example. Use `adw doctor` when the database or Authority is unclear.

- Start with a single `workflow.gm-hz.dev/v1` `WorkflowTemplate`. Discover the relevant node contracts with `adw nodes search QUERY` or `workflow_nodes_list`. Use stable kebab-case IDs, static edges, explicit start/end nodes and branch ports, and fixed subworkflow revisions.
- Declare dependencies in `spec.requires` and in each node's contract. The Host and Authority decide access. Keep opaque connection references in trusted configuration and keep credential values out of templates, inputs, logs and responses.
- Use `core.script@1` for pure JSON mapping, filtering and sorting. Use `core.foreach@1` when each item invokes an external capability or needs separate recovery. Declare `expects` for dynamic Tool/Agent results that feed the graph. Keep external effects and approvals in their Host or approval nodes.

Validate the template and representative inputs. On CLI, `adw validate FILE --input INPUT --strict` fails on validation errors. Check diagnostics even when a command or tool returned successfully. Resolve known structural issues. Review missing capabilities, changed side effects or approvals, and schema changes against the user's request.

Save through the Catalog. For an update, read the current draft, compare the candidate with it, and pass its CAS revision. CLI uses `adw draft get ID`, `adw diff ID FILE`, and `adw draft put FILE --expected REV`. MCP author profile uses `workflow_draft_get`, `workflow_diff`, and `workflow_draft_put`. DSH native uses `workflow_draft_read`, `workflow_diff`, and create, update or import as offered. After a conflict, reread and review the intervening change before updating.

Publish only on request or explicit confirmation. Pass the exact saved draft revision to `adw publish ID --expected REV` or the Host's publish tool. Finish with the ID, saved revision, validation findings, and material semantic changes.
