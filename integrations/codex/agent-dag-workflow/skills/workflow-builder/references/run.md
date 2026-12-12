# Run a published workflow

The Codex Plugin provides `../../scripts/agent-workflow.mjs` relative to the installed Skill directory. Reuse an available command or gateway.

On CLI, `search "<intent>"` resolves candidates. Use `describe ID@REV --view schema` to check inputs and outputs, then `run ID@REV --input FILE` or `--input -` for stdin. Search only if the requested revision needs to be resolved. Use `demo` when the user requests the bundled local order example.

On the MCP Gateway, the equivalents are `workflow_search`, `workflow_describe` with `view: "schema"`, and `workflow_run` with the exact `ref` and inputs. The fixed gateway covers the whole catalog.

DSH native authoring tools have a different contract. Resolve the published revision and schema from Canvas or the caller's provided workflow context. Native `workflow_run` takes separate `id`, integer `revision`, and `inputs`. A draft snapshot is not a published revision. If the necessary metadata is unavailable, ask for it rather than guessing a revision or switching to an inline test.

The CLI's `agent-workflow.cli/v1` envelope distinguishes command execution (`ok`) from the workflow result (`data.status`). Use `run-get RUN_ID` for an accepted or running launch. Report pauses and needs-attention as operator decisions. Read compact status or trace before event pages. Consult [recovery](recover.md) if launch is interrupted or execution needs investigation.
