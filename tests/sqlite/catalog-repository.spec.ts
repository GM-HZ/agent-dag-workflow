import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import {
  DagWorkflowEngine,
  InMemoryWorkflowRunStore,
  registerCoreNodes,
  WorkflowNodeRegistry,
  WorkflowPauseError,
  type JsonValue,
  type WorkflowEvent,
  type WorkflowRunCheckpoint,
  type WorkflowRunRecord,
  type WorkflowRunMetadata,
  type WorkflowRunStore,
  type WorkflowTemplate,
  type WorkflowToolRequest,
} from '../../src/core/index.js'
import { WorkflowTemplateCatalog } from '../../src/catalog/index.js'
import { WorkflowRuntime } from '../../src/runtime/index.js'
import { readWorkflowEventPage } from '../../src/runtime/journal.js'
import {
  WorkflowNodeRegistryService,
  WorkflowScriptRuntimeRegistryService,
} from '../../src/adapters/dsh/index.js'
import { afterEach, describe, expect, it } from 'vitest'
import {
  SQLITE_SCHEMA_VERSION,
  SqliteWorkflowCatalogRepository,
  SqliteWorkflowRunStore,
  SqliteWorkflowRunCoordinator,
  SqliteWorkflowDeliveryStore,
  SqliteWorkflowIngressStore,
  SqliteWorkflowBindingRepository,
} from '../../src/storage/sqlite/index.js'
import { WorkflowResultDeliveryService, WorkflowRunWorker } from '../../src/triggers/core/index.js'
import { SqliteWorkflowRunsService, SqliteWorkflowTemplatesService } from '../../src/adapters/dsh/sqlite-services.js'

const testExecution = { authorityRef: 'test:user', authority: { id: 'test-user' }, origin: { type: 'sdk' } } as const

const temporaryRoots: string[] = []

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function dbPath(): string {
  const root = mkdtempSync(join(tmpdir(), 'agent-dag-workflow-sqlite-'))
  temporaryRoots.push(root)
  return join(root, 'workflows.db')
}

function template(name = 'SQLite workflow'): WorkflowTemplate {
  return {
    apiVersion: 'workflow.gm-hz.dev/v1',
    kind: 'WorkflowTemplate',
    metadata: { id: 'sqlite-test', name },
    spec: {
      inputSchema: { type: 'object', additionalProperties: false },
      outputSchema: { type: 'object', additionalProperties: false },
      nodes: [
        { id: 'start', uses: 'core.start@1', with: {}, inputs: {} },
        { id: 'end', uses: 'core.end@1', with: {}, inputs: {} },
      ],
      edges: [{ id: 'start-end', source: 'start', target: 'end' }],
      outputs: {},
    },
  }
}

function toolTemplate(): WorkflowTemplate {
  const base = template('SQLite run')
  return {
    ...base,
    spec: {
      ...base.spec,
      requires: [
        { kind: 'capability', uses: 'gateway.tool.execute' },
        { kind: 'tool', uses: 'echo' },
      ],
      inputSchema: {
        type: 'object', additionalProperties: false, required: ['message'], properties: { message: { type: 'string' } },
      },
      outputSchema: {
        type: 'object', additionalProperties: false, required: ['answer'], properties: { answer: { type: 'string' } },
      },
      nodes: [
        { id: 'start', uses: 'core.start@1', with: {}, inputs: {} },
        { id: 'call', uses: 'tool.call@1', with: { uses: 'echo' }, inputs: { message: { input: { path: ['message'] } } } },
        { id: 'end', uses: 'core.end@1', with: {}, inputs: { answer: { output: { nodeId: 'call', path: ['result', 'echo'] } } } },
      ],
      edges: [
        { id: 'start-call', source: 'start', target: 'call' },
        { id: 'call-end', source: 'call', target: 'end' },
      ],
      outputs: { answer: { output: { nodeId: 'end', path: ['answer'] } } },
    },
  }
}

class OneShotFailingRunStore implements WorkflowRunStore {
  private armed = true

  constructor(
    private readonly store: SqliteWorkflowRunStore,
    private readonly shouldFail: (events: readonly WorkflowEvent[]) => boolean,
  ) {}

  async createRun(record: WorkflowRunRecord): Promise<void> { await this.store.createRun(record) }
  async commit(runId: string, expectedSeq: number, checkpoint: WorkflowRunCheckpoint, events: readonly WorkflowEvent[]): Promise<void> {
    if (this.armed && this.shouldFail(events)) {
      this.armed = false
      throw new Error('simulated crash before SQLite checkpoint commit')
    }
    await this.store.commit(runId, expectedSeq, checkpoint, events)
  }
  async loadRun(runId: string): Promise<WorkflowRunRecord | undefined> { return this.store.loadRun(runId) }
  async getRunMetadata(runId: string): Promise<WorkflowRunMetadata | undefined> { return this.store.getRunMetadata(runId) }
  async getCheckpoint(runId: string): Promise<WorkflowRunCheckpoint | undefined> { return this.store.getCheckpoint(runId) }
  async readEvents(runId: string, query?: { readonly afterSeq?: number; readonly limit?: number }): Promise<readonly WorkflowEvent[]> { return this.store.readEvents(runId, query) }
  async listRecoverableRuns(): Promise<readonly WorkflowRunRecord[]> { return this.store.listRecoverableRuns() }
}

function workflowRegistry(): WorkflowNodeRegistry {
  const nodes = new WorkflowNodeRegistry()
  registerCoreNodes(nodes)
  return nodes
}

function toolGateway(onCall?: () => void) {
  return {
    async execute(request: WorkflowToolRequest): Promise<JsonValue> {
      onCall?.()
      return { echo: request.inputs.message ?? null }
    },
  }
}

function catalog(repository: SqliteWorkflowCatalogRepository): WorkflowTemplateCatalog {
  const nodes = new WorkflowNodeRegistry()
  registerCoreNodes(nodes)
  return new WorkflowTemplateCatalog(repository, nodes, { now: () => 1234 })
}

describe('SQLite workflow catalog repository', () => {
  it('persists immutable binding revisions and enforces CAS across SQLite connections', async () => {
    const path = dbPath()
    const left = new SqliteWorkflowBindingRepository({ path })
    const right = new SqliteWorkflowBindingRepository({ path })
    const candidate = {
      apiVersion: 'workflow.gm-hz.dev/v1' as const, kind: 'WorkflowBinding' as const, metadata: { id: 'sqlite-hook' },
      spec: { workflow: { id: 'sqlite-test', revision: 1 }, trigger: { uses: 'webhook@1', with: {} }, inputMapping: {}, authorityRef: 'service:sqlite-hook' },
    }
    expect(await left.publish(candidate, 0, 100)).toMatchObject({ metadata: { revision: 1 } })
    await expect(right.publish(candidate, 0, 101)).rejects.toMatchObject({ code: 'BINDING_REVISION_CONFLICT' })
    expect(await right.publish({ ...candidate, spec: { ...candidate.spec, authorityRef: 'service:v2' } }, 1, 102))
      .toMatchObject({ metadata: { revision: 2 }, spec: { authorityRef: 'service:v2' } })
    left.close()
    expect(await right.get('sqlite-hook', 1)).toMatchObject({ metadata: { revision: 1 }, spec: { authorityRef: 'service:sqlite-hook' } })
    expect(await right.list()).toHaveLength(2)
    right.close()
  })

  it('supports the complete catalog contract in memory', async () => {
    const repository = new SqliteWorkflowCatalogRepository({ path: ':memory:' })
    const service = catalog(repository)
    const draft = await service.createDraft(template())
    const updated = await service.updateDraft(draft.id, draft.revision, template('Updated'))
    const published = await service.publish(updated.id, updated.revision)

    expect(published).toMatchObject({ revision: 1, sourceDraftRevision: 2, publishedAt: 1234 })
    expect((await service.getPublished('sqlite-test')).template.metadata.name).toBe('Updated')
    expect(await service.list()).toEqual([expect.objectContaining({ id: 'sqlite-test', draftRevision: 2, publishedRevision: 1 })])
    await service.updateDraft(draft.id, updated.revision, template('Unpublished'))
    expect(await service.search({ query: 'Unpublished' })).toEqual({ items: [] })
    expect(await service.search({ query: 'UPDATED   sqlite' })).toMatchObject({ items: [{ ref: 'sqlite-test@1' }] })
    expect(await service.search({ query: 'sqlite %' })).toEqual({ items: [] })
    expect(await service.search({ query: 'Updated' })).toMatchObject({ items: [{ ref: 'sqlite-test@1', name: 'Updated' }] })
    repository.close()
  })

  it('persists immutable drafts and published revisions across reopen', async () => {
    const path = dbPath()
    const first = new SqliteWorkflowCatalogRepository({ path })
    const service = catalog(first)
    const draft = await service.createDraft(template())
    await service.publish(draft.id, draft.revision)
    first.close()

    const reopened = new SqliteWorkflowCatalogRepository({ path })
    expect(await reopened.readDraft('sqlite-test')).toMatchObject({ revision: 1, contentHash: expect.any(String) })
    expect((await reopened.readPublished('sqlite-test', 1))?.template).toEqual(template())
    reopened.close()
  })

  it('enforces CAS across independent SQLite connections', async () => {
    const path = dbPath()
    const first = new SqliteWorkflowCatalogRepository({ path })
    const second = new SqliteWorkflowCatalogRepository({ path })
    const firstCatalog = catalog(first)
    const secondCatalog = catalog(second)
    const created = await firstCatalog.createDraft(template())
    await secondCatalog.updateDraft(created.id, created.revision, template('Other writer'))

    await expect(firstCatalog.updateDraft(created.id, created.revision, template('Stale writer')))
      .rejects.toEqual(expect.objectContaining({ code: 'CATALOG_REVISION_CONFLICT' }))
    expect((await firstCatalog.readDraft(created.id)).template.metadata.name).toBe('Other writer')
    first.close()
    second.close()
  })

  it('rejects foreign, unversioned and schema-tampered databases', () => {
    const foreignPath = dbPath()
    const foreign = new DatabaseSync(foreignPath)
    foreign.exec('CREATE TABLE unrelated (id INTEGER PRIMARY KEY) STRICT;')
    foreign.close()
    expect(() => new SqliteWorkflowCatalogRepository({ path: foreignPath })).toThrow(/version\/application|schema objects/)

    const tamperedPath = dbPath()
    const initialized = new SqliteWorkflowCatalogRepository({ path: tamperedPath })
    initialized.close()
    const tampered = new DatabaseSync(tamperedPath)
    tampered.exec('DROP TABLE workflow_revisions;')
    tampered.close()
    expect(() => new SqliteWorkflowCatalogRepository({ path: tamperedPath })).toThrow(/schema objects/)
  })

  it('publishes the SQLite catalog as ctx.workflowTemplates and closes on dispose', async () => {
    const ctx = new Context()
    await ctx.plugin(WorkflowScriptRuntimeRegistryService)
    await ctx.plugin(WorkflowNodeRegistryService)
    const service = await ctx.plugin(SqliteWorkflowTemplatesService, { path: ':memory:' })

    const draft = await ctx.workflowTemplates.createDraft(template())
    expect((await ctx.workflowTemplates.publish(draft.id, draft.revision)).revision).toBe(1)
    await service.dispose()
    expect(ctx.get('workflowTemplates')).toBeUndefined()
  })

  it('persists terminal run events and checkpoints across process reopen', async () => {
    const path = dbPath()
    const firstStore = new SqliteWorkflowRunStore({ path })
    const engine = new DagWorkflowEngine(workflowRegistry(), { tools: toolGateway() }, { runStore: firstStore })
    const run = await engine.start({
      template: toolTemplate(), inputs: { message: 'sqlite-run' },
      execution: { ...testExecution, authorityRef: 'session:sqlite-run' },
    })
    expect((await run.result).status).toBe('completed')
    expect((await firstStore.loadRun(run.id))?.checkpoint).toMatchObject({ status: 'completed', resultOutputs: { answer: 'sqlite-run' } })
    firstStore.close()

    const reopened = new SqliteWorkflowRunStore({ path })
    expect((await reopened.loadRun(run.id))?.execution.authorityRef).toBe('session:sqlite-run')
    const replay = await (await new DagWorkflowEngine(workflowRegistry(), { tools: toolGateway() }, { runStore: reopened }).resume({
      runId: run.id, execution: { ...testExecution, authorityRef: 'session:sqlite-run' },
    })).result
    expect(replay).toMatchObject({ status: 'completed', outputs: { answer: 'sqlite-run' } })
    expect((await reopened.loadRun(run.id))?.events.at(-1)).toMatchObject({ type: 'checkpoint.committed' })
    reopened.close()
  })

  it('queries metadata-only run history consistently across SQLite reopen and memory', async () => {
    const path = dbPath()
    const memory = new InMemoryWorkflowRunStore()
    const sqlite = new SqliteWorkflowRunStore({ path })
    const main = toolTemplate()
    const other = { ...main, metadata: { ...main.metadata, id: 'other-workflow' } }
    const origin = { type: 'sdk', unprojected: '__private_example__' }
    try {
      for (const runStore of [memory, sqlite]) {
        let now = 100
        const engine = new DagWorkflowEngine(workflowRegistry(), {
          tools: { async execute(request) {
            if (request.inputs.message === 'pause') throw new WorkflowPauseError('review the result')
            return { echo: request.inputs.message ?? null }
          } },
        }, { runStore, now: () => now })
        const fixtures = [
          { runId: 'old', template: main, authorityRef: 'test:user', time: 100 },
          { runId: 'same-a', template: main, authorityRef: 'test:user', time: 200 },
          { runId: 'same-z', template: main, authorityRef: 'test:user', time: 200 },
          { runId: 'other-workflow', template: other, authorityRef: 'test:user', time: 300 },
          { runId: 'other-authority', template: main, authorityRef: 'test:other-user', time: 400 },
        ] as const
        for (const fixture of fixtures) {
          now = fixture.time
          const pause = fixture.runId === 'same-z'
          const run = await engine.start({
            runId: fixture.runId, template: fixture.template,
            inputs: { message: pause ? 'pause' : '__private_example__' },
            execution: { ...testExecution, authorityRef: fixture.authorityRef, origin },
          })
          expect((await run.result).status).toBe(pause ? 'paused' : 'completed')
        }
      }
    } finally {
      sqlite.close()
    }

    const reopened = new SqliteWorkflowRunStore({ path })
    try {
      const query = { authorityRef: 'test:user', templateId: 'sqlite-test', limit: 1 } as const
      const page = await reopened.listRuns(query)
      expect(page).toEqual(await memory.listRuns(query))
      expect(page.items).toEqual([{
        runId: 'same-z', templateId: 'sqlite-test', templateName: 'SQLite run', authorityRef: 'test:user',
        origin: { type: 'sdk' }, status: 'paused', createdAt: 200, updatedAt: 200,
        checkpointSeq: expect.any(Number), needsAttention: true,
      }])
      expect(page.nextAfter).toEqual({ updatedAt: 200, runId: 'same-z' })
      const after = { ...query, after: page.nextAfter!, limit: 2 }
      const rest = await reopened.listRuns(after)
      expect(rest).toEqual(await memory.listRuns(after))
      expect(rest.items.map(({ runId }) => runId)).toEqual(['same-a', 'old'])
      expect(rest.nextAfter).toBeUndefined()
      expect(JSON.stringify(rest)).not.toContain('__private_example__')
      expect((await reopened.listRuns({ ...query, status: 'completed' })).items[0]).toMatchObject({ runId: 'same-a', needsAttention: false })
      await expect(reopened.listRuns({ limit: 101 })).rejects.toThrow(/between 1 and 100/)
    } finally {
      reopened.close()
    }
  })

  it('exports, backs up, and prunes only bounded terminal run batches', async () => {
    const path = dbPath()
    const backup = path.replace(/\.db$/, '.backup.db')
    const store = new SqliteWorkflowRunStore({ path })
    const run = await new DagWorkflowEngine(workflowRegistry(), { tools: toolGateway() }, { runStore: store })
      .start({ execution: testExecution, template: toolTemplate(), inputs: { message: 'operations' } })
    expect((await run.result).status).toBe('completed')
    expect((await store.exportRun(run.id))?.events.length).toBeGreaterThan(0)

    store.backupTo(backup)
    const copied = new SqliteWorkflowRunStore({ path: backup })
    expect((await copied.loadRun(run.id))?.checkpoint.status).toBe('completed')
    copied.close()

    expect(await store.prune({ terminalBefore: Date.now() + 1, limit: 1 })).toEqual({ runIds: [run.id] })
    expect(await store.loadRun(run.id)).toBeUndefined()
    store.close()
  })

  it('persists needs_attention across reopen before an explicit side-effect retry', async () => {
    const path = dbPath()
    const underlying = new SqliteWorkflowRunStore({ path })
    const failing = new OneShotFailingRunStore(underlying, events => events.some(event => event.type === 'node.completed' && event.nodeId === 'call'))
    let calls = 0
    const first = await new DagWorkflowEngine(workflowRegistry(), { tools: toolGateway(() => { calls++ }) }, { runStore: failing })
      .start({ execution: testExecution, template: toolTemplate(), inputs: { message: 'unknown' } })
    expect((await first.result).status).toBe('failed')
    expect(calls).toBe(1)
    underlying.close()

    const recoveryStore = new SqliteWorkflowRunStore({ path })
    const recovery = new DagWorkflowEngine(workflowRegistry(), { tools: toolGateway(() => { calls++ }) }, { runStore: recoveryStore })
    expect(await (await recovery.resume({ execution: testExecution, runId: first.id })).result).toMatchObject({ status: 'paused', needsAttention: ['call'] })
    recoveryStore.close()

    const finalStore = new SqliteWorkflowRunStore({ path })
    const finalEngine = new DagWorkflowEngine(workflowRegistry(), { tools: toolGateway(() => { calls++ }) }, { runStore: finalStore })
    const result = await (await finalEngine.resume({ execution: testExecution, runId: first.id, unknownNodeResolutions: { call: 'retry' } })).result
    expect(result.status).toBe('completed')
    expect(calls).toBe(2)
    finalStore.close()
  })

  it('rejects an older schema without mutating it', () => {
    const path = dbPath()
    const initialized = new SqliteWorkflowRunStore({ path })
    initialized.close()
    const old = new DatabaseSync(path)
    old.exec('PRAGMA user_version = 10;')
    old.close()

    expect(() => new SqliteWorkflowRunStore({ path })).toThrow(`expected ${SQLITE_SCHEMA_VERSION}`)

    const unchanged = new DatabaseSync(path)
    expect((unchanged.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(10)
    unchanged.close()
  })

  it('coordinates durable worker claims with lease expiry and fencing tokens', async () => {
    const path = dbPath()
    let now = 1_000
    const coordinator = new SqliteWorkflowRunCoordinator({ path, now: () => now })
    await coordinator.enqueue('run-1')
    const first = await coordinator.claim({ workerId: 'worker-a', leaseMs: 100 })
    expect(first).toMatchObject({ runId: 'run-1', workerId: 'worker-a', expiresAt: 1_100 })
    expect(await coordinator.claim({ workerId: 'worker-b', leaseMs: 100 })).toBeUndefined()
    expect(await coordinator.heartbeat({ runId: 'run-1', leaseToken: 'wrong', leaseMs: 100 })).toBe(false)
    now = 1_101
    const second = await coordinator.claim({ workerId: 'worker-b', leaseMs: 100 })
    expect(second?.runId).toBe('run-1')
    expect(second?.leaseToken).not.toBe(first?.leaseToken)
    expect(await coordinator.heartbeat({ runId: 'run-1', leaseToken: first!.leaseToken, leaseMs: 100 })).toBe(false)
    await coordinator.release({ runId: 'run-1', leaseToken: second!.leaseToken })
    expect(await coordinator.claim({ workerId: 'worker-c', leaseMs: 100 })).toBeUndefined()
    coordinator.close()
  })

  it('allows only one of two SQLite-backed workers to execute a queued run', async () => {
    const path = dbPath()
    const nodes = new WorkflowNodeRegistry(); registerCoreNodes(nodes)
    const repository = new SqliteWorkflowCatalogRepository({ path })
    const catalog = new WorkflowTemplateCatalog(repository, nodes)
    const runs = new SqliteWorkflowRunStore({ path })
    const queueA = new SqliteWorkflowRunCoordinator({ path })
    const queueB = new SqliteWorkflowRunCoordinator({ path })
    let calls = 0
    const runtime = new WorkflowRuntime({
      nodes, catalog, runStore: runs, queue: queueA,
      services: { tools: { async execute(request) { calls++; await Promise.resolve(); return { echo: request.inputs.message ?? null } } } },
      authorityResolver: { async resolve(ref) { return { ref } } },
    })
    const draft = await catalog.createDraft(toolTemplate())
    await catalog.publish(draft.id, draft.revision)
    const queued = await runtime.launch({
      target: { type: 'published', id: draft.id, revision: 1 }, inputs: { message: 'once' },
      authorityRef: 'sqlite:worker', origin: { type: 'trigger', source: 'race' }, executionMode: 'background',
    })
    const [left, right] = await Promise.all([
      new WorkflowRunWorker(runtime, queueA).runOnce({ workerId: 'worker-a', leaseMs: 1_000 }),
      new WorkflowRunWorker(runtime, queueB).runOnce({ workerId: 'worker-b', leaseMs: 1_000 }),
    ])
    expect([left, right].filter(value => value !== undefined)).toHaveLength(1)
    expect(await queued.result).toMatchObject({ status: 'completed', outputs: { answer: 'once' } })
    expect(calls).toBe(1)
    expect((await runs.listRuns({ authorityRef: 'sqlite:worker' })).items).toEqual([
      expect.objectContaining({ runId: queued.runId, templateId: draft.id, revision: 1, status: 'completed' }),
    ])
    queueB.close(); queueA.close(); runs.close(); repository.close()
  })

  it('persists unknown result-delivery attempts and deduplicates a successful retry across reopen', async () => {
    const path = dbPath()
    const firstStore = new SqliteWorkflowDeliveryStore({ path })
    const first = new WorkflowResultDeliveryService({ async deliver() { throw new Error('response lost') } }, firstStore, () => 100)
    const request = { runId: 'run-delivery', deliveryRef: 'reply', phase: 'terminal' as const, payload: { ok: true } }
    await expect(first.deliver(request)).rejects.toThrow('response lost')
    expect(await firstStore.listAttention()).toEqual([expect.objectContaining({ attempts: 1, status: 'unknown' })])
    firstStore.close()

    let sends = 0
    const reopened = new SqliteWorkflowDeliveryStore({ path })
    const retry = new WorkflowResultDeliveryService({ async deliver() { sends++ } }, reopened, () => 200)
    await expect(retry.deliver(request)).resolves.toMatchObject({ attempts: 2, status: 'delivered' })
    await retry.deliver(request)
    expect(sends).toBe(1)
    expect(await reopened.listAttention()).toEqual([])
    reopened.close()
  })

  it('limits operation results after filtering the historical binding and run owners', async () => {
    const path = dbPath()
    const bindings = new SqliteWorkflowBindingRepository({ path })
    const ingress = new SqliteWorkflowIngressStore({ path })
    const deliveries = new SqliteWorkflowDeliveryStore({ path })
    const runs = new SqliteWorkflowRunStore({ path })
    try {
      const authorityRef = testExecution.authorityRef
      const otherAuthority = 'test:other'
      const candidate = {
        apiVersion: 'workflow.gm-hz.dev/v1' as const, kind: 'WorkflowBinding' as const, metadata: { id: 'handed-off' },
        spec: { workflow: { id: 'sqlite-test', revision: 1 }, trigger: { uses: 'webhook@1', with: {} }, inputMapping: {}, authorityRef },
      }
      const original = await bindings.publish(candidate, 0, 100)
      const replacement = await bindings.publish({ ...candidate, spec: { ...candidate.spec, authorityRef: otherAuthority } }, 1, 101)
      for (const [binding, receivedAt] of [[original, 100], [replacement, 101]] as const) {
        const triggerId = `trigger-${binding.metadata.revision}`
        const envelope = { schemaVersion: 1 as const, triggerId, source: 'webhook', sourceEventId: triggerId, receivedAt, payload: {} }
        await ingress.acceptOrGet({ ...envelope, dedupeKey: triggerId, binding: binding.metadata, status: 'received', envelope })
      }
      await expect(bindings.list({ authorityRef, latestOnly: true, limit: 1 })).resolves.toEqual([])
      await expect(ingress.list({ authorityRef, limit: 1 })).resolves.toMatchObject([{ triggerId: 'trigger-1' }])
      await expect(ingress.list({ authorityRef: otherAuthority, limit: 1 })).resolves.toMatchObject([{ triggerId: 'trigger-2' }])

      const nodes = new WorkflowNodeRegistry()
      registerCoreNodes(nodes)
      const engine = new DagWorkflowEngine(nodes, {}, { runStore: runs })
      for (const [owner, time] of [[otherAuthority, 100], [authorityRef, 101]] as const) {
        const run = await engine.start({ template: template(), inputs: {}, execution: { ...testExecution, authorityRef: owner } })
        await run.result
        await deliveries.save({ runId: run.id, deliveryRef: 'reply', phase: 'terminal', payload: {}, invocationId: owner,
          updatedAt: time, status: 'unknown', attempts: 1 }, 0)
      }
      await expect(deliveries.listAttention({ authorityRef, limit: 1 })).resolves.toMatchObject([{ invocationId: authorityRef }])
    } finally { deliveries.close(); ingress.close(); bindings.close(); runs.close() }
  })

  it('reads recent and filtered Journal windows through a stable sequence without changing the forward export', async () => {
    const runs = new SqliteWorkflowRunStore({ path: dbPath() })
    try {
      const nodes = new WorkflowNodeRegistry()
      registerCoreNodes(nodes)
      const engine = new DagWorkflowEngine(nodes, { tools: { async execute() { throw new Error('test Tool failed') } } }, { runStore: runs })
      const run = await engine.start({ template: toolTemplate(), inputs: { message: 'hello' }, execution: testExecution })
      await expect(run.result).resolves.toMatchObject({ status: 'failed' })
      const forward = await runs.readEvents(run.id)
      const recent = await readWorkflowEventPage(runs, run.id, { window: 'recent', limit: 3 })
      const expected = forward.slice(-3)
      expect(recent).toEqual({ events: expected, nextBeforeSeq: expected[0]!.seq })
      const earlier = await readWorkflowEventPage(runs, run.id, { window: 'recent', beforeSeq: recent.nextBeforeSeq!, limit: 3 })
      expect(earlier.events).toEqual(forward.slice(-6, -3))
      const filters = { window: 'recent' as const, nodeId: 'call', failuresOnly: true, limit: 1 }
      const failed = await readWorkflowEventPage(runs, run.id, filters)
      expect(failed.events).toMatchObject([{ type: 'node.failed', nodeId: 'call' }])
      expect(failed.nextBeforeSeq).toBe(failed.events[0]!.seq)
      const legacy = { readEvents: runs.readEvents.bind(runs) }
      await expect(readWorkflowEventPage(legacy, run.id, filters)).resolves.toEqual(failed)
      await expect(readWorkflowEventPage(runs, run.id, { ...filters, nodeId: 'start' })).resolves.toEqual({ events: [] })
      await expect(readWorkflowEventPage(runs, run.id, { limit: 1, afterSeq: failed.events[0]!.seq })).resolves.toMatchObject({
        events: [{ seq: failed.events[0]!.seq + 1 }],
      })
    } finally { runs.close() }
  })

  it('atomically deduplicates the same ingress event across two SQLite store instances', async () => {
    const path = dbPath()
    const left = new SqliteWorkflowIngressStore({ path })
    const right = new SqliteWorkflowIngressStore({ path })
    const envelope = { schemaVersion: 1 as const, triggerId: 'left-trigger', source: 'webhook', sourceEventId: 'event-race', receivedAt: 100, payload: {} }
    const base = {
      triggerId: envelope.triggerId, dedupeKey: 'binding@1\0webhook\0event-race', binding: { id: 'binding', revision: 1 },
      source: 'webhook', sourceEventId: 'event-race', status: 'received' as const, receivedAt: 100, envelope,
    }
    const [first, second] = await Promise.all([
      left.acceptOrGet(base),
      right.acceptOrGet({ ...base, triggerId: 'right-trigger', receivedAt: 101, envelope: { ...envelope, triggerId: 'right-trigger', receivedAt: 101 } }),
    ])
    expect([first.accepted, second.accepted].filter(Boolean)).toHaveLength(1)
    const duplicate = first.accepted ? second.record : first.record
    expect(duplicate).toMatchObject({ triggerId: 'left-trigger', duplicateCount: 1, duplicateTriggerIds: ['right-trigger'] })
    expect(await left.list()).toHaveLength(1)
    right.close(); left.close()
  })

  it('publishes the SQLite run store as ctx.workflowRuns', async () => {
    const ctx = new Context()
    const service = await ctx.plugin(SqliteWorkflowRunsService, { path: ':memory:' })
    expect(await ctx.workflowRuns.listRecoverableRuns()).toEqual([])
    await service.dispose()
    expect(ctx.get('workflowRuns')).toBeUndefined()
  })
})
