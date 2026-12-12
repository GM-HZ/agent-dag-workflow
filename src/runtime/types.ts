import type {
  JsonObject,
  WorkflowEvent,
  WorkflowDiagnostic,
  WorkflowExecutionPlanSnapshot,
  WorkflowRunHistoryPage,
  WorkflowRunHistoryQuery,
  WorkflowRunOrigin,
  WorkflowRunResult,
  WorkflowTemplate,
} from '../core/index.js'
import type { PublishedWorkflowRevision, WorkflowCatalogSearchRequest, WorkflowCatalogSearchResult, WorkflowDraft, WorkflowTemplateDiff } from '../catalog/index.js'

export interface WorkflowNodeDescriptor {
  readonly uses: string
  readonly title: string
  readonly description: string
  readonly configSchema: import('../core/index.js').JsonSchema
  readonly inputSchema: import('../core/index.js').JsonSchema
  readonly outputSchema: import('../core/index.js').JsonSchema
  readonly outputPorts: readonly string[]
  readonly effects: 'deterministic' | 'external'
  readonly retry: import('../core/index.js').NodeRetryMode
  readonly dependencyKinds?: readonly string[]
}

export type WorkflowLaunchTarget =
  | { readonly type: 'published'; readonly id: string; readonly revision: number }
  | { readonly type: 'inline'; readonly template: WorkflowTemplate }

/** Read-only readiness check for one set of proposed inputs and caller scope. */
export interface WorkflowValidationContext {
  readonly inputs: JsonObject
  readonly authority?: unknown
}

export interface WorkflowLaunchRequest {
  readonly target: WorkflowLaunchTarget
  readonly inputs: JsonObject
  readonly authorityRef: string
  readonly authority?: unknown
  readonly origin: WorkflowRunOrigin
  readonly traceContext?: { readonly traceId: string; readonly parentSpanId?: string }
  readonly idempotencyKey?: string
  readonly deliveryRef?: string
  /** Foreground executes in the caller; background persists and enqueues for a WorkflowRunWorker. */
  readonly executionMode?: 'foreground' | 'background'
  /** Explicit business cancellation. Transport adapters should use interruptionSignal instead. */
  readonly signal?: AbortSignal
  /** Stops only the current foreground executor and leaves the durable Run recoverable. */
  readonly interruptionSignal?: AbortSignal
  readonly onEvent?: (event: WorkflowEvent) => void
}

export interface WorkflowRunQueue {
  enqueue(runId: string): Promise<void>
}

export interface WorkflowRuntimeResumeRequest {
  readonly runId: string
  readonly authorityRef: string
  readonly authority?: unknown
  readonly signal?: AbortSignal
  /** Stops only the current runner ownership; it never commits run.cancelled. */
  readonly interruptionSignal?: AbortSignal
  readonly unknownNodeResolutions?: Readonly<Record<string, 'retry' | 'fail'>>
  readonly onEvent?: (event: WorkflowEvent) => void
}

export interface WorkflowRuntimeCancelRequest {
  readonly runId: string
  readonly authorityRef: string
  readonly authority?: unknown
  readonly reason?: string
  readonly signal?: AbortSignal
  readonly onEvent?: (event: WorkflowEvent) => void
}

export interface WorkflowLiveEvent {
  readonly schemaVersion: 1
  readonly runId: string
  readonly nodeId: string
  readonly invocationId: string
  readonly liveSeq: number
  readonly type: 'node.output.delta' | 'node.progress' | 'node.message.delta'
  readonly channel?: string
  readonly data: import('../core/index.js').JsonValue
}

export interface WorkflowRunHandle {
  readonly runId: string
  readonly result: Promise<WorkflowRunResult>
  live(options?: { readonly signal?: AbortSignal }): AsyncIterable<WorkflowLiveEvent>
  cancel(reason?: string): Promise<void>
  /** Detach the current executor while keeping a durable Run recoverable. */
  detach(reason?: string): Promise<void>
}

export interface WorkflowRunSummary {
  readonly runId: string
  readonly templateId: string
  readonly status: import('../core/index.js').PersistedWorkflowRunStatus
  readonly semanticHash: string
  readonly plan: WorkflowExecutionPlanSnapshot
  readonly authorityRef: string
  readonly origin: WorkflowRunOrigin
  readonly deliveryRef?: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly checkpointSeq: number
  readonly nodeStates: Readonly<Record<string, import('../core/index.js').WorkflowNodeStatus>>
  readonly edgeStates: Readonly<Record<string, import('../core/index.js').WorkflowEdgeStatus>>
  readonly outputs?: JsonObject
  readonly error?: string
  readonly needsAttention?: readonly string[]
}

export interface WorkflowEventPage {
  readonly events: readonly WorkflowEvent[]
  readonly nextAfterSeq?: number
  readonly nextBeforeSeq?: number
}

export interface WorkflowEventQuery {
  readonly afterSeq?: number
  readonly limit?: number
  /** Include only events committed at or before this sequence. */
  readonly throughSeq?: number
  readonly window?: 'recent'
  readonly beforeSeq?: number
  readonly nodeId?: string
  readonly failuresOnly?: boolean
}

export type WorkflowReplayMode = 'inspect' | 'recorded' | 'live'

export interface WorkflowReplayRequest {
  readonly runId: string
  readonly mode: WorkflowReplayMode
  readonly authorityRef?: string
  readonly authority?: unknown
  readonly signal?: AbortSignal
  /** Stops only the replay executor and never commits run.cancelled. */
  readonly interruptionSignal?: AbortSignal
}

export interface WorkflowRuntimeApi {
  listNodes(): Promise<readonly WorkflowNodeDescriptor[]>
  listTemplates(): Promise<readonly import('../catalog/index.js').WorkflowCatalogSummary[]>
  searchTemplates(request?: WorkflowCatalogSearchRequest): Promise<WorkflowCatalogSearchResult>
  readDraft(id: string): Promise<WorkflowDraft>
  getPublished(id: string, revision?: number): Promise<PublishedWorkflowRevision>
  diffDraft(id: string, candidate: WorkflowTemplate): Promise<WorkflowTemplateDiff>
  validate(template: WorkflowTemplate, context?: WorkflowValidationContext): Promise<readonly WorkflowDiagnostic[]>
  createDraft(template: WorkflowTemplate): Promise<WorkflowDraft>
  updateDraft(id: string, expectedRevision: number, template: WorkflowTemplate): Promise<WorkflowDraft>
  publish(id: string, expectedDraftRevision: number): Promise<PublishedWorkflowRevision>
  launch(request: WorkflowLaunchRequest): Promise<WorkflowRunHandle>
  resume(request: WorkflowRuntimeResumeRequest): Promise<WorkflowRunHandle>
  /** Commits an authoritative terminal cancellation; safe to call after process restart. */
  cancel(request: WorkflowRuntimeCancelRequest): Promise<WorkflowRunResult>
  findRunIdByKey?(authorityRef: string, key: string): Promise<string | undefined>
  getRun(runId: string): Promise<WorkflowRunSummary | undefined>
  listRuns?(query?: WorkflowRunHistoryQuery): Promise<WorkflowRunHistoryPage>
  readEvents(runId: string, query?: WorkflowEventQuery): Promise<WorkflowEventPage>
  replay(request: WorkflowReplayRequest): Promise<WorkflowRunHandle>
}
