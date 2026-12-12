import { Context, Service } from '@deepseek-ai/cordis'
import { WorkflowAgentAccess, type WorkflowRunProjection } from '../../access/index.js'
import { readAgentRun, type RunSelector } from '../../access/invocation.js'
import { randomUUID } from 'node:crypto'
import {
  InMemoryWorkflowRunStore,
  WorkflowCapabilityRegistry,
  WorkflowExecutionError,
  WorkflowNodeRegistry,
  WorkflowScriptRuntimeRegistry,
  jsonExpressionRuntime,
  registerCoreNodes,
  snapshotJsonValue,
  stableJsonStringify,
  type WorkflowEvent,
  type WorkflowCapabilityDisposer,
  type WorkflowNodeDefinition,
  type WorkflowNodeDisposer,
  type WorkflowScriptRuntimeDefinition,
  type WorkflowScriptRuntimeDisposer,
  type WorkflowRunCheckpoint,
  type WorkflowRunEventWindow,
  type WorkflowRunRecord,
  type WorkflowRunMetadata,
  type WorkflowRunResult,
  type WorkflowRunStore,
  type WorkflowEngineServices,
} from '../../core/index.js'
import {
  InMemoryWorkflowCatalogRepository,
  WorkflowTemplateCatalog,
  type PublishedWorkflowRevision,
  type WorkflowCatalogRepository,
  type WorkflowCatalogSummary,
  type WorkflowCatalogSearchRequest,
  type WorkflowCatalogSearchResult,
  type WorkflowDraft,
  type WorkflowRevisionPage,
  type WorkflowTemplateDiff,
} from '../../catalog/index.js'
import type { JsonObject, WorkflowDiagnostic, WorkflowRunHistoryPage, WorkflowRunHistoryQuery, WorkflowTemplate } from '../../core/index.js'
import { WorkflowRuntime, type WorkflowRunHandle } from '../../runtime/index.js'
import {
  InMemoryWorkflowBindingRepository,
  InMemoryWorkflowDeliveryStore,
  InMemoryWorkflowIngressStore,
  WorkflowBindingCatalog,
  WorkflowBindingError,
  WorkflowTriggerDefinitionRegistry,
  type WorkflowBindingListQuery,
  type WorkflowBindingRepository,
  type WorkflowDeliveryListQuery,
  type WorkflowDeliveryRecord,
  type WorkflowDeliveryStore,
  type WorkflowIngressListQuery,
  type WorkflowIngressRecord,
  type WorkflowIngressStore,
  type WorkflowTriggerBinding,
  type WorkflowTriggerBindingCandidate,
  type WorkflowTriggerDefinition,
} from '../../triggers/core/index.js'
import type {
  DshAgentLike,
  DshDagWorkflowResumeRequest,
  DshDagWorkflowStartRequest,
  DshToolBatchRegistryLike,
  DshToolRegistryLike,
  DshApprovalRuntimeLike,
  DshWorkflowPluginConfig,
  DshWorkflowRun,
} from './types.js'
import { executeDshTool, selectDshSubagent, startDshSubagent, type DshSubagents } from './runtime-api.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    workflowNodes: WorkflowNodeRegistryService
    workflowCapabilities: WorkflowCapabilityRegistryService
    workflowScripts: WorkflowScriptRuntimeRegistryService
    workflowTemplates: WorkflowTemplatesService
    workflowRuns: WorkflowRunsService
    workflowTriggers: WorkflowTriggerRegistryService
    workflowBindings: WorkflowBindingsService
    workflowIngress: WorkflowIngressRecordsService
    workflowDelivery: WorkflowDeliveryRecordsService
    dagWorkflowEngine: DagWorkflowEngineService
  }

  interface Events {
    'dag-workflow/event'(event: WorkflowEvent, parent: DshAgentLike): void
  }
}

export class WorkflowTriggerRegistryService extends Service {
  readonly registry = new WorkflowTriggerDefinitionRegistry()
  constructor(ctx: Context) { super(ctx, 'workflowTriggers') }
  register(definition: WorkflowTriggerDefinition): () => void { return this.registry.register(definition) }
  list(): readonly WorkflowTriggerDefinition[] { return this.registry.list() }
}

export abstract class WorkflowBindingsService extends Service {
  constructor(ctx: Context) { super(ctx, 'workflowBindings') }
  abstract publish(candidate: WorkflowTriggerBindingCandidate, expectedRevision: number): Promise<WorkflowTriggerBinding>
  abstract get(id: string, revision?: number): Promise<WorkflowTriggerBinding>
  abstract list(query?: WorkflowBindingListQuery): Promise<readonly WorkflowTriggerBinding[]>
}

export class RepositoryWorkflowBindingsService extends WorkflowBindingsService {
  static inject = ['workflowTemplates', 'workflowTriggers']
  private readonly catalog: WorkflowBindingCatalog
  constructor(ctx: Context, repository: WorkflowBindingRepository) {
    super(ctx)
    this.catalog = new WorkflowBindingCatalog(repository, ctx.workflowTemplates, ctx.workflowTriggers.registry)
  }
  publish(candidate: WorkflowTriggerBindingCandidate, expectedRevision: number): Promise<WorkflowTriggerBinding> { return this.catalog.publish(candidate, expectedRevision) }
  get(id: string, revision?: number): Promise<WorkflowTriggerBinding> { return this.catalog.get(id, revision) }
  list(query?: WorkflowBindingListQuery): Promise<readonly WorkflowTriggerBinding[]> { return this.catalog.list(query) }
}

export class InMemoryWorkflowBindingsService extends RepositoryWorkflowBindingsService {
  constructor(ctx: Context) { super(ctx, new InMemoryWorkflowBindingRepository()) }
}

export abstract class WorkflowIngressRecordsService extends Service implements WorkflowIngressStore {
  constructor(ctx: Context) { super(ctx, 'workflowIngress') }
  abstract acceptOrGet(record: WorkflowIngressRecord): Promise<{ readonly record: WorkflowIngressRecord; readonly accepted: boolean }>
  abstract markLaunched(triggerId: string, runId: string): Promise<void>
  abstract markRejected(triggerId: string, reasonCode: string): Promise<void>
  abstract get(triggerId: string): Promise<WorkflowIngressRecord | undefined>
  abstract listPending(): Promise<readonly WorkflowIngressRecord[]>
  abstract list(query?: WorkflowIngressListQuery): Promise<readonly WorkflowIngressRecord[]>
}

export class InMemoryWorkflowIngressRecordsService extends WorkflowIngressRecordsService {
  private readonly store = new InMemoryWorkflowIngressStore(async ({ id, revision }) => {
    try { return (await this.ctx.get('workflowBindings')?.get(id, revision))?.spec.authorityRef }
    catch (error: unknown) {
      if (error instanceof WorkflowBindingError && error.code === 'BINDING_NOT_FOUND') return undefined
      throw error
    }
  })
  acceptOrGet(record: WorkflowIngressRecord) { return this.store.acceptOrGet(record) }
  markLaunched(triggerId: string, runId: string) { return this.store.markLaunched(triggerId, runId) }
  markRejected(triggerId: string, reasonCode: string) { return this.store.markRejected(triggerId, reasonCode) }
  get(triggerId: string) { return this.store.get(triggerId) }
  listPending() { return this.store.listPending() }
  list(query?: WorkflowIngressListQuery) { return this.store.list(query) }
}

export abstract class WorkflowDeliveryRecordsService extends Service implements WorkflowDeliveryStore {
  constructor(ctx: Context) { super(ctx, 'workflowDelivery') }
  abstract get(invocationId: string): Promise<WorkflowDeliveryRecord | undefined>
  abstract save(record: WorkflowDeliveryRecord, expectedAttempts: number): Promise<void>
  abstract listAttention(query?: WorkflowDeliveryListQuery): Promise<readonly WorkflowDeliveryRecord[]>
}

export class InMemoryWorkflowDeliveryRecordsService extends WorkflowDeliveryRecordsService {
  private readonly store = new InMemoryWorkflowDeliveryStore(async runId =>
    (await this.ctx.get('workflowRuns')?.getRunMetadata(runId))?.execution.authorityRef)
  get(invocationId: string) { return this.store.get(invocationId) }
  save(record: WorkflowDeliveryRecord, expectedAttempts: number) { return this.store.save(record, expectedAttempts) }
  listAttention(query?: WorkflowDeliveryListQuery) { return this.store.listAttention(query) }
}

export class WorkflowCapabilityRegistryService extends Service {
  readonly registry = new WorkflowCapabilityRegistry()

  constructor(ctx: Context) {
    super(ctx, 'workflowCapabilities')
  }

  register<T>(capability: string, service: T): WorkflowCapabilityDisposer {
    return this.registry.register(capability, service)
  }

  resolve<T = unknown>(capability: string): T | undefined {
    return this.registry.resolve<T>(capability)
  }

  list(): readonly string[] {
    return this.registry.list()
  }
}

export class WorkflowScriptRuntimeRegistryService extends Service {
  readonly registry = new WorkflowScriptRuntimeRegistry()

  constructor(ctx: Context) {
    super(ctx, 'workflowScripts')
    ctx.effect(() => this.registry.register(jsonExpressionRuntime), 'agent-dag-workflow: json.expr runtime')
  }

  register(definition: WorkflowScriptRuntimeDefinition): WorkflowScriptRuntimeDisposer {
    return this.registry.register(definition)
  }

  resolve(uses: string): WorkflowScriptRuntimeDefinition | undefined {
    return this.registry.resolve(uses)
  }

  list(): readonly WorkflowScriptRuntimeDefinition[] {
    return this.registry.list()
  }
}

type DshRuntimeContext = Context & {
  readonly tools: DshToolRegistryLike | DshToolBatchRegistryLike
  readonly subagents: DshSubagents
  readonly approval: DshApprovalRuntimeLike
}

export class WorkflowNodeRegistryService extends Service {
  static inject = ['workflowScripts']

  readonly registry = new WorkflowNodeRegistry()

  constructor(ctx: Context) {
    super(ctx, 'workflowNodes')
    ctx.effect(() => registerCoreNodes(this.registry, {
      scriptRuntimes: ctx.workflowScripts.registry,
    }), 'agent-dag-workflow: core nodes')
  }

  register(definition: WorkflowNodeDefinition): WorkflowNodeDisposer {
    return this.registry.register(definition)
  }

  resolve(uses: string): WorkflowNodeDefinition | undefined {
    return this.registry.resolve(uses)
  }

  list(): readonly WorkflowNodeDefinition[] {
    return this.registry.list()
  }
}

type RecentRunQuery = Pick<WorkflowRunHistoryQuery, 'templateId' | 'query' | 'status' | 'from' | 'through' | 'limit'>

export abstract class DagWorkflowEngineService extends Service {
  constructor(ctx: Context) {
    super(ctx, 'dagWorkflowEngine')
  }

  abstract start(request: DshDagWorkflowStartRequest): Promise<DshWorkflowRun>
  abstract validate(template: WorkflowTemplate, inputs: JsonObject, parent: object): Promise<readonly WorkflowDiagnostic[]>
  abstract resume(request: DshDagWorkflowResumeRequest): Promise<DshWorkflowRun>
  abstract cancel(request: import('./types.js').DshDagWorkflowCancelRequest): Promise<WorkflowRunResult>
  abstract owns(runId: string, parent: object): Promise<boolean>
  abstract authorityRefFor?(parent: object): string | undefined
  abstract recentRuns?(query: RecentRunQuery, parent: object): Promise<JsonObject>
  abstract readRun?(selector: RunSelector, parent: object): Promise<WorkflowRunProjection>
  abstract listRuns?(query: Omit<WorkflowRunHistoryQuery, 'authorityRef'>, parent: object): Promise<WorkflowRunHistoryPage>
  abstract isActive?(runId: string): boolean
}

export abstract class WorkflowRunsService extends Service implements WorkflowRunStore {
  constructor(ctx: Context) {
    super(ctx, 'workflowRuns')
  }

  abstract createRun(record: WorkflowRunRecord): Promise<void>
  abstract commit(runId: string, expectedSeq: number, checkpoint: WorkflowRunCheckpoint, events: readonly WorkflowEvent[]): Promise<void>
  abstract loadRun(runId: string): Promise<WorkflowRunRecord | undefined>
  abstract getRunMetadata(runId: string): Promise<WorkflowRunMetadata | undefined>
  async getRunInputs(runId: string): Promise<JsonObject | undefined> { return (await this.loadRun(runId))?.inputs }
  abstract getCheckpoint(runId: string): Promise<WorkflowRunCheckpoint | undefined>
  abstract readEvents(runId: string, query?: { readonly afterSeq?: number; readonly limit?: number }): Promise<readonly WorkflowEvent[]>
  abstract queryEvents?(runId: string, query: WorkflowRunEventWindow): Promise<readonly WorkflowEvent[]>
  abstract listRecoverableRuns(): Promise<readonly WorkflowRunRecord[]>
  abstract listRuns?(query?: WorkflowRunHistoryQuery): Promise<WorkflowRunHistoryPage>
}

export class InMemoryWorkflowRunsService extends WorkflowRunsService {
  private readonly store = new InMemoryWorkflowRunStore()

  async createRun(record: WorkflowRunRecord): Promise<void> { await this.store.createRun(record) }
  async commit(runId: string, expectedSeq: number, checkpoint: WorkflowRunCheckpoint, events: readonly WorkflowEvent[]): Promise<void> {
    await this.store.commit(runId, expectedSeq, checkpoint, events)
  }
  async loadRun(runId: string): Promise<WorkflowRunRecord | undefined> { return this.store.loadRun(runId) }
  async getRunMetadata(runId: string): Promise<WorkflowRunMetadata | undefined> { return this.store.getRunMetadata(runId) }
  async getCheckpoint(runId: string): Promise<WorkflowRunCheckpoint | undefined> { return this.store.getCheckpoint(runId) }
  async readEvents(runId: string, query?: { readonly afterSeq?: number; readonly limit?: number }): Promise<readonly WorkflowEvent[]> { return this.store.readEvents(runId, query) }
  queryEvents(runId: string, query: WorkflowRunEventWindow) { return this.store.queryEvents(runId, query) }
  async listRecoverableRuns(): Promise<readonly WorkflowRunRecord[]> { return this.store.listRecoverableRuns() }
  listRuns(query?: WorkflowRunHistoryQuery) { return this.store.listRuns(query) }
}

export abstract class WorkflowTemplatesService extends Service {
  constructor(ctx: Context) {
    super(ctx, 'workflowTemplates')
  }

  abstract createDraft(template: WorkflowTemplate): Promise<WorkflowDraft>
  abstract readDraft(id: string): Promise<WorkflowDraft>
  abstract updateDraft(id: string, expectedRevision: number, template: WorkflowTemplate): Promise<WorkflowDraft>
  abstract validate(template: WorkflowTemplate): Promise<readonly WorkflowDiagnostic[]>
  abstract diff(id: string, candidate: WorkflowTemplate): Promise<WorkflowTemplateDiff>
  abstract publish(id: string, expectedDraftRevision: number): Promise<PublishedWorkflowRevision>
  abstract getPublished(id: string, revision?: number): Promise<PublishedWorkflowRevision>
  abstract search?(request: WorkflowCatalogSearchRequest): Promise<WorkflowCatalogSearchResult>
  abstract listRevisions?(id: string, query?: { readonly before?: number; readonly limit?: number }): Promise<WorkflowRevisionPage>
  abstract list(): Promise<readonly WorkflowCatalogSummary[]>
}

export abstract class RepositoryWorkflowTemplatesService extends WorkflowTemplatesService {
  private readonly catalog: WorkflowTemplateCatalog

  constructor(ctx: Context, repository: WorkflowCatalogRepository) {
    super(ctx)
    this.catalog = new WorkflowTemplateCatalog(repository, ctx.workflowNodes.registry)
  }

  async createDraft(template: WorkflowTemplate): Promise<WorkflowDraft> { return this.catalog.createDraft(template) }
  async readDraft(id: string): Promise<WorkflowDraft> { return this.catalog.readDraft(id) }
  async updateDraft(id: string, expectedRevision: number, template: WorkflowTemplate): Promise<WorkflowDraft> {
    return this.catalog.updateDraft(id, expectedRevision, template)
  }
  async validate(template: WorkflowTemplate): Promise<readonly WorkflowDiagnostic[]> { return this.catalog.validate(template) }
  async diff(id: string, candidate: WorkflowTemplate): Promise<WorkflowTemplateDiff> { return this.catalog.diff(id, candidate) }
  async publish(id: string, expectedDraftRevision: number): Promise<PublishedWorkflowRevision> { return this.catalog.publish(id, expectedDraftRevision) }
  async getPublished(id: string, revision?: number): Promise<PublishedWorkflowRevision> { return this.catalog.getPublished(id, revision) }
  search(request: WorkflowCatalogSearchRequest) { return this.catalog.search(request) }
  listRevisions(id: string, query?: { readonly before?: number; readonly limit?: number }) { return this.catalog.listRevisions(id, query) }
  async list(): Promise<readonly WorkflowCatalogSummary[]> { return this.catalog.list() }
}

export class InMemoryWorkflowTemplatesService extends RepositoryWorkflowTemplatesService {
  static inject = ['workflowNodes']

  constructor(ctx: Context) {
    super(ctx, new InMemoryWorkflowCatalogRepository())
  }
}

export class DshDagWorkflowEngineService extends DagWorkflowEngineService {
  static inject = ['tools', 'subagents', 'approval', 'workflowCapabilities', 'workflowNodes', 'workflowTemplates', 'workflowRuns']

  private readonly runtime: WorkflowRuntime
  private readonly active = new Map<string, DshWorkflowRun>()
  private readonly resuming = new Set<string>()
  private readonly authorityRefs = new WeakMap<object, string>()
  constructor(ctx: Context, private readonly config: DshWorkflowPluginConfig = {}) {
    super(ctx)
    const runtime = ctx as DshRuntimeContext
    const tools = runtime.tools
    const services: WorkflowEngineServices = {
      capabilities: ctx.workflowCapabilities.registry,
      tools: {
        list: async authority => {
          if (!isDshAgentLike(authority)) throw new WorkflowExecutionError('DSH_AGENT_INVALID', 'Tool discovery requires the owning DSH Agent')
          return tools.schemas(authority).map(schema => ({
            uses: schema.name, title: schema.name, description: schema.description,
            inputSchema: schema.parameters, idempotency: 'never',
          }))
        },
        execute: async request => {
          if (!isDshAgentLike(request.authority)) {
            throw new WorkflowExecutionError('DSH_AGENT_MISSING', 'tool.call requires the owning DSH Agent', { nodeId: request.nodeId })
          }
          const started = performance.now()
          const result = await executeDshTool(tools, {
            callId: request.invocationId, name: request.uses, arguments: request.inputs,
            signal: request.signal, agent: request.authority,
          }).finally(() => { request.reportEvidence?.({ durationMs: performance.now() - started }) })
          if (result.workflowEvidence !== undefined) request.reportEvidence?.(result.workflowEvidence)
          if (result.isError) {
            throw new WorkflowExecutionError('DSH_TOOL_FAILED', renderError(result.error), { nodeId: request.nodeId })
          }
          return result.value
        },
      },
      agents: {
        execute: async request => {
          if (!isDshAgentLike(request.authority)) {
            throw new WorkflowExecutionError('DSH_AGENT_MISSING', 'agent.run requires the owning DSH Agent', { nodeId: request.nodeId })
          }
          const started = performance.now()
          const run = await startDshSubagent(runtime.subagents, {
            label: request.nodeId,
            prompt: [{ type: 'text', text: renderDshAgentPrompt(request.prompt, request.skills) }],
            parent: request.authority,
            signal: request.signal,
            ...(request.outputSchema === undefined ? {} : { outputSchema: request.outputSchema }),
          }, request.tools)
          request.reportEvidence?.({ childRunId: run.id })
          let execution: Awaited<typeof run.result> | undefined
          let executionError: unknown
          try {
            execution = await run.result
          } catch (error: unknown) {
            executionError = error
          }
          request.reportEvidence?.({ durationMs: performance.now() - started })
          if (execution?.workflowEvidence !== undefined) request.reportEvidence?.(execution.workflowEvidence)
          let disposalError: unknown
          try {
            await run.dispose()
          } catch (error: unknown) {
            disposalError = error
          }
          if (executionError !== undefined || disposalError !== undefined) {
            const errors = [executionError, disposalError].filter(error => error !== undefined)
            throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'subagent execution and disposal failed')
          }
          if (execution === undefined) throw new Error('subagent result was not available')
          if (execution.stopReason !== 'completed') {
            const diagnostic = execution.diagnostic === undefined ? '' : `: ${execution.diagnostic}`
            throw new WorkflowExecutionError('DSH_AGENT_FAILED', `subagent stopped with ${execution.stopReason}${diagnostic}`, { nodeId: request.nodeId })
          }
          const contentValue = snapshotJsonValue(execution.output)
          if (!Array.isArray(contentValue)) throw new Error('subagent output was not a JSON array')
          const content = contentValue as readonly import('../../core/index.js').JsonValue[]
          const structured = execution.structured === undefined ? undefined : snapshotJsonValue(execution.structured)
          return {
            runId: run.id,
            content,
            ...(structured === undefined ? {} : { structured }),
          }
        },
      },
      approvals: {
        request: async request => {
          if (!isDshAgentLike(request.authority)) {
            throw new WorkflowExecutionError('DSH_AGENT_MISSING', 'human.approval requires the owning DSH Agent', { nodeId: request.nodeId })
          }
          const details = Object.keys(request.details).length === 0
            ? ''
            : `\nWorkflow details: ${stableJsonStringify(request.details)}`
          return runtime.approval.request({
            agent: request.authority,
            toolName: request.action,
            callId: request.invocationId,
            reason: `${request.reason}${details}`,
            signal: request.signal,
          })
        },
      },
    }
    this.runtime = new WorkflowRuntime({
      nodes: ctx.workflowNodes.registry,
      catalog: ctx.workflowTemplates as unknown as WorkflowTemplateCatalog,
      runStore: ctx.workflowRuns,
      services,
      ...(config.artifactStore === undefined ? {} : { artifactStore: config.artifactStore }),
      ...(config.capturePolicy === undefined ? {} : { capturePolicy: config.capturePolicy }),
      checkNodeReadiness: node => {
        if (node.uses !== 'agent.run@1') return undefined
        try {
          selectDshSubagent(runtime.subagents, {
            nodeId: node.id,
            outputSchema: node.with.outputSchema !== undefined,
            depthLimit: false,
            toolFilter: node.with.tools !== undefined,
          })
          return undefined
        } catch (error: unknown) {
          if (!(error instanceof WorkflowExecutionError)) throw error
          return { code: error.code, severity: 'error', message: error.message }
        }
      },
    })
    ctx.effect(() => async () => {
      const runs = [...this.active.values()]
      await Promise.all(runs.map(run => run.dispose()))
      this.active.clear()
    }, 'agent-dag-workflow: active runs')
  }

  async validate(template: WorkflowTemplate, inputs: JsonObject, parent: object): Promise<readonly WorkflowDiagnostic[]> {
    if (!isDshAgentLike(parent)) throw new WorkflowExecutionError('DSH_AGENT_INVALID', 'parent must expose a DSH Session')
    return this.runtime.validate(template, { inputs, authority: parent })
  }

  async start(request: DshDagWorkflowStartRequest): Promise<DshWorkflowRun> {
    const parent = request.parent
    if (!isDshAgentLike(parent)) throw new WorkflowExecutionError('DSH_AGENT_INVALID', 'parent must expose a DSH Session')
    const observe = createRunObserver(this.ctx, parent, request.onEvent)
    const authorityRef = this.authorityReference(parent)
    const handle = await this.runtime.launch({
      target: request.target ?? { type: 'inline', template: request.template },
      inputs: request.inputs,
      authorityRef,
      authority: parent,
      origin: request.origin ?? { type: 'host', source: 'dsh' },
      ...(request.idempotencyKey === undefined ? {} : { idempotencyKey: request.idempotencyKey }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
      ...(request.interruptionSignal === undefined ? {} : { interruptionSignal: request.interruptionSignal }),
      onEvent: observe,
    })
    return this.track(handle)
  }

  async resume(request: DshDagWorkflowResumeRequest): Promise<DshWorkflowRun> {
    const parent = request.parent
    if (!isDshAgentLike(parent)) throw new WorkflowExecutionError('DSH_AGENT_INVALID', 'parent must expose a DSH Session')
    const record = await this.ctx.workflowRuns.getRunMetadata(request.runId)
    if (record === undefined) throw new WorkflowExecutionError('RUN_NOT_FOUND', `workflow run not found: ${request.runId}`)
    const authorityRef = this.authorityReference(parent)
    if (record.execution.authorityRef !== authorityRef) {
      throw new WorkflowExecutionError('AUTHORITY_MISMATCH', 'resume owner does not match the persisted run authority')
    }
    if (this.isActive(request.runId)) throw new WorkflowExecutionError('RUN_ACTIVE', `workflow run is already active: ${request.runId}`)
    const observe = createRunObserver(this.ctx, parent, request.onEvent)
    this.resuming.add(request.runId)
    try {
      return this.track(await this.runtime.resume({
        runId: request.runId,
        authorityRef,
        authority: parent,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
        ...(request.interruptionSignal === undefined ? {} : { interruptionSignal: request.interruptionSignal }),
        ...(request.unknownNodeResolutions === undefined ? {} : { unknownNodeResolutions: request.unknownNodeResolutions }),
        onEvent: observe,
      }))
    } finally {
      this.resuming.delete(request.runId)
    }
  }

  isActive(runId: string): boolean { return this.active.has(runId) || this.resuming.has(runId) }

  private track(handle: WorkflowRunHandle): DshWorkflowRun {
    const current = this.active.get(handle.runId)
    if (current !== undefined) return current
    const run = adaptRunHandle(handle)
    this.active.set(run.id, run)
    const clear = () => { if (this.active.get(run.id) === run) this.active.delete(run.id) }
    void run.result.then(clear, error => {
      clear()
      this.ctx.logger.error(`agent-dag-workflow: run ${run.id} execution stopped: ${renderError(error)}`)
    })
    return run
  }

  async cancel(request: import('./types.js').DshDagWorkflowCancelRequest): Promise<WorkflowRunResult> {
    const parent = request.parent
    if (!isDshAgentLike(parent)) throw new WorkflowExecutionError('DSH_AGENT_INVALID', 'parent must expose a DSH Session')
    const authorityRef = this.authorityReference(parent)
    return this.runtime.cancel({
      runId: request.runId,
      authorityRef,
      authority: parent,
      ...(request.reason === undefined ? {} : { reason: request.reason }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
      ...(request.onEvent === undefined ? {} : { onEvent: request.onEvent }),
    })
  }

  async owns(runId: string, parent: object): Promise<boolean> {
    if (!isDshAgentLike(parent)) return false
    const metadata = await this.ctx.workflowRuns.getRunMetadata(runId)
    return metadata !== undefined && metadata.execution.authorityRef === this.authorityReference(parent)
  }

  authorityRefFor(parent: object): string | undefined {
    return isDshAgentLike(parent) ? this.authorityReference(parent) : undefined
  }

  async readRun(selector: RunSelector, parent: object) {
    if (!isDshAgentLike(parent)) throw new WorkflowExecutionError('DSH_AGENT_INVALID', 'parent must expose a DSH Session')
    return readAgentRun(new WorkflowAgentAccess(this.runtime), selector, {
      authorityRef: this.authorityReference(parent), authority: parent, origin: { type: 'host', source: 'dsh' },
    })
  }

  async listRuns(query: Omit<WorkflowRunHistoryQuery, 'authorityRef'>, parent: object): Promise<WorkflowRunHistoryPage> {
    if (!isDshAgentLike(parent)) throw new WorkflowExecutionError('DSH_AGENT_INVALID', 'parent must expose a DSH Session')
    const authorityRef = this.authorityReference(parent)
    const page = await this.runtime.listRuns({ ...query, authorityRef })
    return { ...page, items: page.items.filter(item => item.authorityRef === authorityRef) }
  }

  // Separate from listRuns: Canvas, full receipts and mutations always retain their owner checks.
  async recentRuns(query: RecentRunQuery, parent: object): Promise<JsonObject> {
    if (!isDshAgentLike(parent)) throw new WorkflowExecutionError('DSH_AGENT_INVALID', 'parent must expose a DSH Session')
    const owner = this.authorityReference(parent)
    const personal = this.config.historyScope === 'personal' && owner.startsWith('dsh-session:')
    const limit = query.limit ?? 5
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10) throw new Error('history limit must be 1-10')
    const page = await this.runtime.listRuns({
      ...query, limit, ...(personal ? { origin: 'dsh' } : { authorityRef: owner }),
    })
    const visible = page.items.filter(item => personal
      ? item.origin.type === 'host' && item.origin.source === 'dsh' && item.authorityRef.startsWith('dsh-session:')
      : item.authorityRef === owner)
    const items = await Promise.all(visible.map(async item => {
      const { runId, templateId, templateName, revision, status, updatedAt } = item
      const summary = {
        runId, templateId, templateName, status, updatedAt, owned: item.authorityRef === owner,
        ...(revision === undefined ? {} : { revision }),
      }
      if (status !== 'failed') return summary
      const failures = await this.ctx.workflowRuns.queryEvents?.(runId, {
        afterSeq: 0, throughSeq: item.checkpointSeq, limit: 10, descending: true, failuresOnly: true,
      })
      const failed = failures?.find(event => event.type === 'node.failed')
      if (!failed) return summary
      // Messages can include Host payloads. Only expose known diagnostics and stable error codes.
      return {
        ...summary, failedNode: failed.nodeId, seq: failed.seq,
        ...(failed.errorCode && /^[A-Z][A-Z0-9_]{0,79}$/.test(failed.errorCode) ? { errorCode: failed.errorCode } : {}),
        ...(failed.error === 'division by zero' ? { reason: 'division by zero' } : {}),
      }
    }))
    return snapshotJsonValue({
      scope: personal ? 'personal' : 'session', items,
      ...(items.length ? {
        hint: 'Report items[].runId verbatim as the verified Run ID, including dag-idem- IDs. It is never an idempotencyKey. For owned=false use this summary only. Full lookup is restricted to the original owner.',
      } : { hint: personal
        ? 'No matching DSH runs. Check the workflow filter or original profile.'
        : 'Only the current authority is visible. Reopen the original session or check its Canvas history. Do not retry or inspect another database.' }),
    }) as JsonObject
  }

  private authorityReference(parent: DshAgentLike): string {
    if (this.config.recovery !== undefined) return ownerReference(this.config, parent)
    const existing = this.authorityRefs.get(parent)
    if (existing !== undefined) return existing
    const reference = `dsh-session:${randomUUID()}`
    this.authorityRefs.set(parent, reference)
    return reference
  }
}

function renderDshAgentPrompt(prompt: string, skills: readonly string[] | undefined): string {
  if (skills === undefined || skills.length === 0) return prompt
  return [
    `Required workflow skill dependencies: ${skills.map(skill => JSON.stringify(skill)).join(', ')}.`,
    'Load and follow those skills when they are available before completing this task.',
    '',
    prompt,
  ].join('\n')
}

export class WorkflowRecoveryCoordinator {
  static inject = ['workflowRuns', 'dagWorkflowEngine']

  constructor(ctx: Context, config: DshWorkflowPluginConfig) {
    if (config.recovery === undefined) return
    ctx.effect(() => {
      const controller = new AbortController()
      const task = recoverPersistedWorkflowRuns(ctx, config.recovery!, controller.signal)
      void task.catch(error => {
        if (!controller.signal.aborted) ctx.logger.error(`agent-dag-workflow: recovery coordinator failed: ${renderError(error)}`)
      })
      return async () => {
        controller.abort('workflow recovery coordinator disposed')
        await task.catch(() => {})
      }
    }, 'agent-dag-workflow: recover persisted runs')
  }
}

export async function recoverPersistedWorkflowRuns(
  ctx: Context,
  recovery: NonNullable<DshWorkflowPluginConfig['recovery']>,
  signal: AbortSignal,
): Promise<readonly string[]> {
  const started: string[] = []
  for (const record of await ctx.workflowRuns.listRecoverableRuns()) {
    signal.throwIfAborted()
    if (record.checkpoint.status !== 'running') continue
    try {
      const parent = await recovery.resolve(record.execution.authorityRef, { runId: record.runId, signal })
      signal.throwIfAborted()
      if (parent === undefined) {
        ctx.logger.warn(`agent-dag-workflow: authority unavailable for run ${record.runId}; leaving it recoverable`)
        continue
      }
      if (!isDshAgentLike(parent)) {
        ctx.logger.warn(`agent-dag-workflow: authority returned an invalid Agent for run ${record.runId}`)
        continue
      }
      if (recovery.reference(parent) !== record.execution.authorityRef) {
        ctx.logger.warn(`agent-dag-workflow: authority reference mismatch for run ${record.runId}`)
        continue
      }
      await ctx.dagWorkflowEngine.resume({ runId: record.runId, parent, interruptionSignal: signal })
      started.push(record.runId)
    } catch (error: unknown) {
      if (signal.aborted) throw error
      ctx.logger.warn(`agent-dag-workflow: failed to recover run ${record.runId}: ${renderError(error)}`)
    }
  }
  return started
}

function createRunObserver(
  ctx: Context,
  parent: DshAgentLike,
  requestObserver?: (event: WorkflowEvent) => void,
): (event: WorkflowEvent) => void {
  return event => {
    try { ctx.emit('dag-workflow/event', event, parent) } catch (error: unknown) {
      ctx.logger.warn(`agent-dag-workflow: event listener failed: ${renderError(error)}`)
    }
    try { requestObserver?.(event) } catch (error: unknown) {
      ctx.logger.warn(`agent-dag-workflow: request observer failed: ${renderError(error)}`)
    }
  }
}

function adaptRunHandle(handle: WorkflowRunHandle): DshWorkflowRun {
  const result = handle.result
  return {
    id: handle.runId,
    result,
    cancel: reason => handle.cancel(reason),
    async dispose() {
      await handle.detach('DSH executor detached')
      await result
    },
  }
}

function isDshAgentLike(value: unknown): value is DshAgentLike {
  if (value === null || typeof value !== 'object' || !('session' in value)) return false
  const session = value.session
  return session !== null && typeof session === 'object' && 'append' in session && typeof session.append === 'function'
}

function ownerReference(config: DshWorkflowPluginConfig, parent: DshAgentLike): string {
  if (config.recovery === undefined) throw new Error('recovery configuration is required')
  const reference = config.recovery.reference(parent)
  if (typeof reference !== 'string' || reference.length === 0 || reference.length > 1024) {
    throw new WorkflowExecutionError('RUN_OWNER_REFERENCE_INVALID', 'recovery.reference must return 1-1024 characters')
  }
  return reference
}

function renderError(error: unknown): string {
  if (error instanceof Error) return error.message
  if (error !== null && typeof error === 'object' && 'message' in error && typeof error.message === 'string') return error.message
  try {
    return String(error)
  } catch {
    return '[unrenderable error]'
  }
}
