import type {
  JsonObject,
  JsonValue,
  WorkflowEvent,
  WorkflowHostInvocationEvidence,
  WorkflowRunOrigin,
  WorkflowRunResult,
  WorkflowTemplate,
} from '../../core/index.js'
import type { WorkflowLaunchTarget } from '../../runtime/index.js'
import type { WorkflowArtifactStore, WorkflowCapturePolicy } from '../../journal/index.js'

export interface DshSessionLike {
  readonly id?: string
  append(type: string, data: unknown): unknown
}

export interface DshAgentLike {
  readonly session: DshSessionLike
}

export interface DshSubagentRunLike {
  readonly id: string
  readonly result: Promise<{
    readonly output: readonly JsonValue[]
    readonly structured?: unknown
    readonly diagnostic?: string
    readonly stopReason: string
    readonly workflowEvidence?: WorkflowHostInvocationEvidence
  }>
  dispose(): Promise<void>
}

export interface DshSubagentRequest {
  readonly label?: string
  readonly prompt: readonly { readonly type: 'text'; readonly text: string }[]
  readonly parent: DshAgentLike
  readonly signal: AbortSignal
  readonly outputSchema?: Readonly<Record<string, unknown>>
  readonly maxDepth?: number
}

export interface DshSubagentProviderLike {
  readonly capabilities: {
    readonly outputSchema: boolean
    readonly depthLimit: boolean
    readonly toolFilter?: boolean
    readonly persona?: boolean
  }
  readonly inheritsParentContext?: boolean
}

export interface DshSubagentRuntimeLike {
  list(): readonly string[]
  getProvider(name: string): DshSubagentProviderLike | undefined
  start(target: string, request: DshSubagentRequest & {
    readonly toolFilter?: {
      readonly allow?: readonly string[]
      readonly deny?: readonly string[]
    }
  }): Promise<DshSubagentRunLike>
}

export interface DshSubagentActivationRuntimeLike {
  getProvider(name: string): DshSubagentProviderLike | undefined
  startActivation(request: DshSubagentRequest & {
    readonly provider: string
    readonly label: string
    readonly delivery: 'caller'
  }): Promise<Omit<DshSubagentRunLike, 'id'> & { readonly childId: string }>
}

export type DshApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

export interface DshApprovalRuntimeLike {
  request(request: {
    readonly agent: DshAgentLike
    readonly toolName: string
    readonly callId: string
    readonly reason: string
    readonly signal: AbortSignal
  }): Promise<DshApprovalOutcome>
}

export interface DshToolRuntimeInput {
  readonly callId: string
  readonly name: string
  readonly arguments: JsonObject
  readonly signal: AbortSignal
  readonly agent: DshAgentLike
}

export type DshToolRuntimeResult = (
  | { readonly isError: false; readonly value: JsonValue }
  | { readonly isError: true; readonly error: unknown }
) & { readonly workflowEvidence?: WorkflowHostInvocationEvidence }

export interface DshToolRuntimeLike {
  execute(input: DshToolRuntimeInput): Promise<DshToolRuntimeResult>
}

export interface DshToolRunContextLike {
  readonly agent?: DshAgentLike
  readonly signal: AbortSignal
}

export interface DshWorkflowToolDefinition {
  readonly name: string
  readonly description: string
  readonly parameters: Readonly<Record<string, unknown>>
  readonly output: {
    readonly schema: Readonly<Record<string, unknown>>
    render(args: unknown, value: JsonValue): readonly { readonly type: 'text'; readonly text: string }[]
  }
  readonly isConcurrencySafe?: (args: unknown) => boolean
  execute(args: unknown, context: DshToolRunContextLike): Promise<JsonValue>
}

interface DshToolCatalogLike {
  register(definition: DshWorkflowToolDefinition): () => void
  schemas(scope?: unknown): readonly {
    readonly name: string
    readonly description: string
    readonly parameters: Readonly<Record<string, unknown>>
  }[]
}

export interface DshToolRegistryLike extends DshToolCatalogLike, DshToolRuntimeLike {}

export interface DshToolBatchRuntimeLike {
  readonly setExecutor: unknown
  execute(input: {
    readonly calls: readonly {
      readonly type: 'tool-call'
      readonly id: string
      readonly name: string
      readonly arguments: string
    }[]
    readonly signal: AbortSignal
    readonly agent: DshAgentLike
  }): Promise<{ readonly results: readonly { readonly callId: string; readonly result: DshToolRuntimeResult }[] }>
}

export interface DshToolBatchRegistryLike extends DshToolCatalogLike, DshToolBatchRuntimeLike {}

export interface DshSkillRuntimeLike {
  register(skill: {
    readonly name: string
    readonly description: string
    readonly source: string
    readonly content: string
    readonly resourceBase?: { readonly kind: 'directory'; readonly path: string }
    readonly invocation?: { readonly modelInvocable: boolean; readonly userInvocable: boolean }
  }): () => void
}

export type DshDagWorkflowStartRequest = {
  readonly inputs: JsonObject
  readonly parent: object
  readonly idempotencyKey?: string
  readonly origin?: WorkflowRunOrigin
  readonly signal?: AbortSignal
  /** Request/transport lifetime; aborting it detaches without cancelling the durable Run. */
  readonly interruptionSignal?: AbortSignal
  readonly onEvent?: (event: WorkflowEvent) => void
} & (
  | { readonly template: WorkflowTemplate; readonly target?: never }
  | { readonly target: WorkflowLaunchTarget; readonly template?: never }
)

export interface DshDagWorkflowEngine {
  start(request: DshDagWorkflowStartRequest): Promise<DshWorkflowRun>
  resume(request: DshDagWorkflowResumeRequest): Promise<DshWorkflowRun>
  cancel(request: DshDagWorkflowCancelRequest): Promise<WorkflowRunResult>
  owns(runId: string, parent: object): Promise<boolean>
}

export interface DshDagWorkflowCancelRequest {
  readonly runId: string
  readonly parent: object
  readonly reason?: string
  readonly signal?: AbortSignal
  readonly onEvent?: (event: WorkflowEvent) => void
}

export interface DshDagWorkflowResumeRequest {
  readonly runId: string
  readonly parent: object
  readonly signal?: AbortSignal
  /** Host/runner shutdown signal; unlike signal it must not cancel the durable Run. */
  readonly interruptionSignal?: AbortSignal
  readonly onEvent?: (event: WorkflowEvent) => void
  readonly unknownNodeResolutions?: Readonly<Record<string, 'retry' | 'fail'>>
}

export interface DshWorkflowRun {
  readonly id: string
  readonly result: Promise<WorkflowRunResult>
  cancel(reason?: string): Promise<void>
  dispose(): Promise<void>
}

export interface DshWorkflowPluginConfig {
  /** Personal scope shares bounded diagnostic summaries across local DSH sessions only. */
  readonly historyScope?: 'session' | 'personal'
  readonly catalog?: 'memory' | 'external'
  readonly runStore?: 'memory' | 'external'
  readonly artifactStore?: WorkflowArtifactStore
  readonly capturePolicy?: WorkflowCapturePolicy
  /** Optional restart coordinator. Both callbacks must use Host-owned session/Agent state. */
  readonly recovery?: {
    readonly reference: (parent: DshAgentLike) => string
    readonly resolve: (authorityRef: string, context: {
      readonly runId: string
      readonly signal: AbortSignal
    }) => Promise<DshAgentLike | undefined>
  }
}

export type DshDagWorkflowEvent = WorkflowEvent
