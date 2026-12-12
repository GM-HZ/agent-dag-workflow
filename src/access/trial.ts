import { createHash } from 'node:crypto'
import { stableJsonStringify, type JsonObject, type WorkflowTemplate } from '../core/index.js'
import { WorkflowAccessError } from './errors.js'

// Runtime scopes keys by authority. Never consult another identity to suppress a trial.
export function trialKey(semanticHash: string, inputs: JsonObject, explicit?: string): string {
  if (explicit !== undefined) {
    if (!explicit.length || explicit.length > 512) throw new WorkflowAccessError('WORKFLOW_REQUEST_INVALID', 'Invalid trial idempotency key')
    return explicit
  }
  const hash = createHash('sha256').update(semanticHash).update(stableJsonStringify(inputs)).digest('hex')
  return `trial:${hash}`
}

export function checkTrialEffects(template: WorkflowTemplate, deterministic: (uses: string) => boolean, allowLive?: boolean) {
  const external = template.spec.nodes.filter(node => !deterministic(node.uses))
  if (external.length && allowLive !== true) {
    throw new WorkflowAccessError('WORKFLOW_REQUEST_INVALID',
      `Trial includes external nodes (${external.map(node => node.id).join(', ')}). Only for an authorized live test use --allow-live (DSH allowLive: true).`)
  }
}
