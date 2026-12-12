# Diagnose or recover a run

Use the original database or Host and authorized run identity. Start with `adw run-get RUN_ID` or `adw trace RUN_ID`. For the last visible run use `adw trace --latest`, optionally with `--workflow ID`. Use events or `--stats` only to locate a failure, retry, or timing issue. The MCP gateway offers `workflow_run_get` and `workflow_trace`. For DSH native sessions, use Canvas Run History when trace tools are unavailable.

Read CLI `error.hints` or `data.hints` with the observed status. Missing workflow or revision metadata calls for catalog lookup. An invalid input usually calls for correcting the input. An invalid external result calls for inspecting the failing node and contract. An authority denial requires the appropriate authorization. A Host load or contract error belongs in the selected Host configuration or gateway.

After an ambiguous launch, look up the Run ID or inspect runs under the same Authority. If a retry is authorized and the original launch had a stable idempotency key, replay the identical launch request with that same key only on a surface that supports it. Preserve revision, inputs and Authority. An unknown non-idempotent outcome needs operator resolution before retry. A paused run also needs an explicit continuation decision appropriate to its state.

Use `adw replay RUN_ID --mode inspect` to inspect without executing. Use `--mode recorded` when requested to reproduce using recorded Host results. Use `--mode live` only when the user authorizes calling the external capabilities again. Prefer the smallest trace page that supports your diagnosis. Report the Run ID, status, failing node or decision, and what was verified.
