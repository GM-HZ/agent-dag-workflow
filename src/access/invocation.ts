import type { JsonObject, WorkflowDiagnostic } from '../core/index.js'
import { WorkflowAccessError, workflowErrorHints } from './errors.js'
import type { AgentAccessContext, WorkflowAgentAccessApi, WorkflowRunProjection, WorkflowSearchResult } from './types.js'

export function validationReport(ref: string, diagnostics: readonly WorkflowDiagnostic[]) {
  const first = diagnostics.find(item => item.severity === 'error')
  return {
    ref, valid: !first, diagnostics,
    ...(first ? { hints: workflowErrorHints(first.code) ?? workflowErrorHints('WORKFLOW_VALIDATION_FAILED') } : {}),
  }
}

export async function validatePublished(access: WorkflowAgentAccessApi, ref: string, context: AgentAccessContext, inputs?: JsonObject) {
  const { template } = await access.describe({ ref, view: 'template' }, context)
  if (!template) throw new WorkflowAccessError('WORKFLOW_NOT_FOUND', 'Published template unavailable')
  const { diagnostics } = await access.validate(template, context, inputs)
  return validationReport(ref, diagnostics)
}

export function compactSearch(page: WorkflowSearchResult) {
  return { ...page, items: page.items.map(({ ref, name }) => ({ ref, name })) }
}

export function runHints(status: string): readonly string[] | undefined {
  if (status === 'paused') return ['Inspect the trace and resolve pending decisions before resuming. Never retry uncertain effects blindly.']
  if (status === 'failed' || status === 'cancelled') return ['Inspect the run trace for the failing node and its last recorded result before retrying.']
  return undefined
}

export function withRunHints<T extends { readonly status: string }>(result: T) {
  const hints = runHints(result.status)
  return hints ? { ...result, hints } : result
}

/** A verified key match is a receipt. Never echo the caller's raw key. */
export function runReceipt(run: WorkflowRunProjection, byKey: boolean, compact: boolean) {
  const result = withRunHints(compact ? compactRun(run) : run)
  return byKey ? { ...result, matchedBy: 'idempotencyKey' } : result
}

function compactRun(run: WorkflowRunProjection) {
  const { runId, ref, status, outputs, error, needsAttention } = run
  return {
    runId, ref, status,
    ...(outputs === undefined ? {} : { outputs }),
    ...(error === undefined ? {} : { error }),
    ...(needsAttention === undefined ? {} : { needsAttention }),
  }
}

export interface RunSelector { readonly runId?: string; readonly idempotencyKey?: string }

export async function readAgentRun(access: WorkflowAgentAccessApi, selector: RunSelector, context: AgentAccessContext) {
  const { runId, idempotencyKey } = selector
  if ((runId === undefined) === (idempotencyKey === undefined)) {
    throw new WorkflowAccessError('WORKFLOW_REQUEST_INVALID', 'Provide exactly one of runId or idempotencyKey')
  }
  if (idempotencyKey === undefined) return access.getRun(runId!, context)
  if (!access.getRunByKey) throw new WorkflowAccessError('WORKFLOW_HISTORY_UNAVAILABLE', 'Key lookup is not available on this host')
  return access.getRunByKey(idempotencyKey, context)
}
