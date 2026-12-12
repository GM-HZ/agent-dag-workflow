import { workflowErrorHints } from '../../access/errors.js'
import { runHints } from '../../access/invocation.js'
import { normalizeWorkflowAccessError, type WorkflowAccessErrorShape } from '../../access/index.js'

export const WORKFLOW_CLI_PROTOCOL_VERSION = 'agent-workflow.cli/v1' as const

export interface WorkflowCliSuccess<T> {
  readonly protocolVersion: typeof WORKFLOW_CLI_PROTOCOL_VERSION
  readonly ok: true
  readonly data: T
  readonly meta: { readonly command: string; readonly durationMs: number }
}

export interface WorkflowCliFailure {
  readonly protocolVersion: typeof WORKFLOW_CLI_PROTOCOL_VERSION
  readonly ok: false
  readonly error: WorkflowAccessErrorShape
  readonly meta: { readonly command: string; readonly durationMs: number }
}

export type WorkflowCliEnvelope<T> = WorkflowCliSuccess<T> | WorkflowCliFailure

export function workflowCliSuccess<T>(command: string, durationMs: number, data: T): WorkflowCliSuccess<T> {
  return { protocolVersion: WORKFLOW_CLI_PROTOCOL_VERSION, ok: true, data, meta: { command, durationMs } }
}

export function workflowCliFailure(command: string, durationMs: number, error: unknown): WorkflowCliFailure {
  const normalized = normalizeWorkflowAccessError(error)
  const hints = workflowCliErrorHints(normalized)
  return {
    protocolVersion: WORKFLOW_CLI_PROTOCOL_VERSION,
    ok: false,
    error: {
      code: normalized.code,
      message: normalized.message,
      ...(normalized.diagnostics === undefined ? {} : { diagnostics: normalized.diagnostics }),
      ...(normalized.details === undefined ? {} : { details: normalized.details }),
      ...(hints.length === 0 ? {} : { hints }),
    },
    meta: { command, durationMs },
  }
}

export function workflowCliErrorHints(error: WorkflowAccessErrorShape): readonly string[] {
  if (error.code === 'WORKFLOW_HOST_LOAD_FAILED') return [
    'Check that --host points to an existing ESM module and that all of its imports are installed.',
    'The module must export default or a named host object.',
  ]
  if (error.code === 'WORKFLOW_HOST_INVALID') return [
    'Export defineWorkflowCliHost({ services: { tools: { execute() {} } } }) from the Host module.',
    'Only implement gateways used by the Workflow; a Provider layer is not required.',
  ]
  const common = workflowErrorHints(error.code) ?? []
  if (error.code === 'WORKFLOW_RUN_FAILED' && ['TOOL_GATEWAY_MISSING', 'AGENT_GATEWAY_MISSING'].includes(engineCode(error) ?? '')) {
    return [...common, 'Pass --host <module.mjs> with the required generic Tool/Agent gateway.']
  }
  if (error.code === 'WORKFLOW_REQUEST_INVALID') return ['Check npm exec --no -- adw help COMMAND --json for supported parameters.']
  return common
}

export function workflowCliRunHints(result: { readonly runId: string; readonly status: string; readonly error?: string }): readonly string[] {
  const common = runHints(result.status)
  if (!common) return []
  return [
    ...common,
    `Use data.traceCommand for the original database and identity. In the same configured project: npm exec --no -- adw trace ${result.runId} --events`,
    ...(/(?:TOOL|AGENT)_GATEWAY_MISSING|Workflow(?:Tool|Agent)Gateway/u.test(result.error ?? '')
      ? ['Pass --host <module.mjs> with the gateway required by the failed node.'] : []),
  ]
}

export function workflowCliExitCode(error: unknown): number {
  const code = normalizeWorkflowAccessError(error).code
  if (code === 'WORKFLOW_REQUEST_INVALID' || code === 'WORKFLOW_REVISION_REQUIRED' || code === 'WORKFLOW_HOST_INVALID' || code === 'WORKFLOW_HOST_LOAD_FAILED') return 2
  if (code === 'WORKFLOW_RUN_NOT_FOUND' || code === 'WORKFLOW_VALIDATION_FAILED' || code === 'WORKFLOW_ALREADY_EXISTS' || code === 'WORKFLOW_REVISION_CONFLICT' || code === 'WORKFLOW_NOT_FOUND') return 3
  if (code === 'WORKFLOW_AUTHORITY_DENIED') return 4
  if (code === 'WORKFLOW_RUN_FAILED' || code === 'WORKFLOW_RUN_CANCELLED' || code === 'WORKFLOW_OUTPUT_INVALID' || code === 'WORKFLOW_NEEDS_ATTENTION') return 5
  return 6
}

function engineCode(error: WorkflowAccessErrorShape): string | undefined {
  if (error.details === null || typeof error.details !== 'object' || Array.isArray(error.details)) return undefined
  const code = (error.details as { readonly engineCode?: unknown }).engineCode
  return typeof code === 'string' ? code : undefined
}
