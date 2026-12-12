import { describe, expect, it, vi } from 'vitest'
import { WorkflowAgentAccess } from '../../src/access/index.js'
import { InMemoryWorkflowCatalogRepository, WorkflowTemplateCatalog } from '../../src/catalog/index.js'
import { InMemoryWorkflowRunStore, WorkflowNodeRegistry, registerCoreNodes } from '../../src/core/index.js'
import { WorkflowRuntime } from '../../src/runtime/index.js'
import { toolWorkflowTemplate } from './fixtures.js'

describe('WorkflowAgentAccess', () => {
  it('provides bounded discovery, explicit schema loading, compact runs, and authoritative trace', async () => {
    const nodes = new WorkflowNodeRegistry()
    registerCoreNodes(nodes)
    const runtime = new WorkflowRuntime({
      nodes,
      catalog: new WorkflowTemplateCatalog(new InMemoryWorkflowCatalogRepository(), nodes),
      runStore: new InMemoryWorkflowRunStore(),
      services: { tools: { async execute(request) { return { echo: request.inputs.message ?? null } } } },
    })
    const access = new WorkflowAgentAccess(runtime)
    const context = { authorityRef: 'agent:test', authority: {}, origin: { type: 'sdk', source: 'access-test' } }
    const draft = await access.putDraft({ ...toolWorkflowTemplate(), metadata: { ...toolWorkflowTemplate().metadata, description: 'Echo one message safely.' } }, context)
    const published = await access.publish(draft.id, draft.revision, context)
    expect(published.ref).toBe('tool-flow@1')
    expect(await access.search({ query: 'safely', limit: 1 }, context)).toMatchObject({ items: [{ ref: 'tool-flow@1' }] })
    const summary = await access.describe({ ref: 'tool-flow@1' }, context)
    expect(summary.inputSchema).toBeUndefined()
    expect(summary.template).toBeUndefined()
    const schema = await access.describe({ ref: 'tool-flow@1', view: 'schema' }, context)
    expect(schema.inputSchema).toMatchObject({ required: ['message'] })
    expect(schema.template).toBeUndefined()
    const result = await access.run({ ref: 'tool-flow@1', inputs: { message: 'access' } }, context)
    expect(result).toMatchObject({ status: 'completed', outputs: { answer: 'access' } })
    const run = await access.getRun(result.runId, context)
    expect(run).toMatchObject({ ref: 'tool-flow@1', status: 'completed' })
    expect(run).not.toHaveProperty('plan')
    expect(await access.trace({ runId: result.runId }, context)).toMatchObject({ run: { status: 'completed' } })
    const events = await access.trace({ runId: result.runId, view: 'events', limit: 3 }, context)
    expect(events.events).toHaveLength(3)
    expect(events.nextAfterSeq).toBeTypeOf('number')
  })

  it('enforces run authorization and explicit live consent for a draft trial', async () => {
    const nodes = new WorkflowNodeRegistry()
    registerCoreNodes(nodes)
    const execute = vi.fn(async () => ({ echo: 'hello' }))
    const runtime = new WorkflowRuntime({
      nodes, catalog: new WorkflowTemplateCatalog(new InMemoryWorkflowCatalogRepository(), nodes),
      runStore: new InMemoryWorkflowRunStore(), services: { tools: { execute } },
    })
    const access = new WorkflowAgentAccess(runtime)
    const context = { authorityRef: 'agent:test', authority: {}, origin: { type: 'sdk' } }
    const { id, revision } = await access.putDraft(toolWorkflowTemplate(), context)
    const request = { id, expectedRevision: revision, inputs: { message: 'hello' }, allowLive: true }
    const denied = new WorkflowAgentAccess(runtime, { authorize: request => request.operation !== 'run' })
    await expect(denied.testDraft(request, context)).rejects.toMatchObject({ code: 'WORKFLOW_AUTHORITY_DENIED' })
    await expect(access.testDraft({ ...request, allowLive: false }, context)).rejects.toMatchObject({ code: 'WORKFLOW_REQUEST_INVALID' })
    expect(execute).not.toHaveBeenCalled()
    expect(await access.testDraft(request, context)).toMatchObject({ draftRevision: revision, status: 'completed', outputs: { answer: 'hello' } })
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('fails closed when a caller omits the published revision', async () => {
    const nodes = new WorkflowNodeRegistry()
    registerCoreNodes(nodes)
    const access = new WorkflowAgentAccess(new WorkflowRuntime({
      nodes,
      catalog: new WorkflowTemplateCatalog(new InMemoryWorkflowCatalogRepository(), nodes),
      runStore: new InMemoryWorkflowRunStore(),
    }))
    await expect(access.describe({ ref: 'tool-flow' }, { authorityRef: 'agent:test', authority: {}, origin: { type: 'sdk' } }))
      .rejects.toMatchObject({ code: 'WORKFLOW_REVISION_REQUIRED' })
  })

  it('isolates persisted runs by authority unless an explicit access policy allows them', async () => {
    const nodes = new WorkflowNodeRegistry()
    registerCoreNodes(nodes)
    const runtime = new WorkflowRuntime({
      nodes,
      catalog: new WorkflowTemplateCatalog(new InMemoryWorkflowCatalogRepository(), nodes),
      runStore: new InMemoryWorkflowRunStore(),
      services: { tools: { async execute(request) { return { echo: request.inputs.message ?? null } } } },
    })
    const access = new WorkflowAgentAccess(runtime)
    const owner = { authorityRef: 'tenant:owner', authority: {}, origin: { type: 'sdk' as const, source: 'owner' } }
    const stranger = { authorityRef: 'tenant:stranger', authority: {}, origin: { type: 'sdk' as const, source: 'stranger' } }
    const draft = await access.putDraft(toolWorkflowTemplate(), owner)
    await access.publish(draft.id, draft.revision, owner)
    const result = await access.run({ ref: 'tool-flow@1', inputs: { message: 'private' }, idempotencyKey: 'same-key' }, owner)
    const denied = new WorkflowAgentAccess(runtime, { authorize: request => request.operation !== 'run.get' })
    await expect(denied.getRunByKey('same-key', owner)).rejects.toMatchObject({ code: 'WORKFLOW_AUTHORITY_DENIED' })
    await expect(access.getRunByKey('same-key', stranger)).rejects.toMatchObject({ code: 'WORKFLOW_RUN_NOT_FOUND' })
    const second = await access.run({ ref: 'tool-flow@1', inputs: { message: 'separate' }, idempotencyKey: 'same-key' }, stranger)
    expect(second.runId).not.toBe(result.runId)
    expect((await access.getRunByKey('same-key', owner)).runId).toBe(result.runId)
    expect((await access.getRunByKey('same-key', stranger)).runId).toBe(second.runId)

    await expect(access.getRun(result.runId, stranger)).rejects.toMatchObject({ code: 'WORKFLOW_AUTHORITY_DENIED' })
    await expect(access.trace({ runId: result.runId, view: 'events' }, stranger)).rejects.toMatchObject({ code: 'WORKFLOW_AUTHORITY_DENIED' })
    await expect(access.replay(result.runId, 'inspect', stranger)).rejects.toMatchObject({ code: 'WORKFLOW_AUTHORITY_DENIED' })
    await expect(access.resume(result.runId, stranger)).rejects.toMatchObject({ code: 'WORKFLOW_AUTHORITY_DENIED' })

    const operatorAccess = new WorkflowAgentAccess(runtime, {
      authorize: request => request.resourceAuthorityRef === undefined || request.context.authorityRef === 'operator:root',
    })
    await expect(operatorAccess.getRun(result.runId, { ...stranger, authorityRef: 'operator:root' }))
      .resolves.toMatchObject({ status: 'completed', outputs: { answer: 'private' } })
  })

  it('treats request disconnect as executor interruption instead of business cancellation', async () => {
    const nodes = new WorkflowNodeRegistry(); registerCoreNodes(nodes)
    const runs = new InMemoryWorkflowRunStore()
    const runtime = new WorkflowRuntime({
      nodes,
      catalog: new WorkflowTemplateCatalog(new InMemoryWorkflowCatalogRepository(), nodes),
      runStore: runs,
      services: { tools: { async execute() { return new Promise(() => {}) } } },
    })
    const access = new WorkflowAgentAccess(runtime)
    const owner = { authorityRef: 'agent:transport', authority: {}, origin: { type: 'mcp' as const, source: 'test' } }
    const draft = await access.putDraft(toolWorkflowTemplate(), owner); await access.publish(draft.id, draft.revision, owner)
    const controller = new AbortController()
    const pending = access.run({ ref: 'tool-flow@1', inputs: { message: 'disconnect' } }, { ...owner, signal: controller.signal })
    await vi.waitFor(async () => expect((await runs.listRecoverableRuns()).length).toBe(1))
    controller.abort('client disconnected')
    await expect(pending).resolves.toMatchObject({ status: 'failed', error: 'workflow executor interrupted: client disconnected' })
    const record = (await runs.listRecoverableRuns())[0]!
    expect(record.checkpoint.status).toBe('running')
    expect(record.events.some(event => event.type === 'run.cancelled')).toBe(false)
  })
})
