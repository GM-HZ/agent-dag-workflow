import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { parse } from 'yaml'
import { checkTrialEffects, trialKey } from '../../access/trial.js'
import { WorkflowAccessError, workflowAccessErrorShape } from '../../access/index.js'
import { runReceipt, validationReport, withRunHints } from '../../access/invocation.js'
import {
  isJsonObject,
  materializeWorkflowTemplate,
  snapshotJsonObject,
  snapshotJsonValue,
  stableJsonStringify,
  type JsonObject,
  type JsonValue,
  type WorkflowTemplate,
} from '../../core/index.js'
import type {
  DshAgentLike,
  DshSkillRuntimeLike,
  DshToolBatchRegistryLike,
  DshToolRegistryLike,
  DshToolRunContextLike,
  DshWorkflowToolDefinition,
} from './types.js'
import { currentAgentCapabilities, type DshSubagents } from './runtime-api.js'

type AuthoringContext = Context & {
  readonly tools: DshToolRegistryLike | DshToolBatchRegistryLike
  readonly subagents: DshSubagents
  readonly skills: DshSkillRuntimeLike
}

const objectOutput = { type: 'object' } as const
const templateProperty = { type: 'object', description: 'A complete WorkflowTemplate v1 JSON object.' } as const
const idProperty = { type: 'string', pattern: '^[a-z][a-z0-9-]*$' } as const
const keyProperty = { type: 'string', minLength: 1, maxLength: 512 } as const
const revisionProperty = { type: 'integer', minimum: 1 } as const
const DSH_STRUCTURED_OUTPUT_SCHEMA = Object.freeze({
  dialect: 'dsh.object-json-schema/v1',
  rootType: 'object',
  keywords: ['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const'],
  annotations: ['description', 'title', 'default', 'examples'],
})

export class WorkflowAuthoringService {
  static inject = ['tools', 'subagents', 'skills', 'workflowNodes', 'workflowScripts', 'workflowTemplates', 'dagWorkflowEngine']

  constructor(ctx: Context) {
    ctx.effect(() => registerWorkflowAuthoring(ctx), 'agent-dag-workflow: authoring tools and skill')
  }
}

export function registerWorkflowAuthoring(rawContext: Context): () => void {
  const ctx = rawContext as AuthoringContext
  const skill = loadWorkflowBuilderSkill()
  const disposers = workflowToolDefinitions(ctx).map(definition => ctx.tools.register(definition))
  disposers.push(ctx.skills.register(skill))
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    for (const dispose of disposers.reverse()) dispose()
  }
}

export function workflowToolDefinitions(ctx: Context): readonly DshWorkflowToolDefinition[] {
  return [
    tool('workflow_search', 'Find latest published workflows. Use 1-2 keywords, all must match across id, name and description. Excludes drafts.', {
      query: { type: 'string', maxLength: 256 },
      limit: { type: 'integer', minimum: 1, maximum: 50 },
      after: { type: 'string', maxLength: 256 },
    }, async args => {
      if (!ctx.workflowTemplates.search) throw new WorkflowAccessError('WORKFLOW_CATALOG_ERROR', 'Published search unavailable')
      const { query, after, limit } = objectArgs(args)
      const page = await ctx.workflowTemplates.search({
        ...(query === undefined || query === '' ? {} : { query: stringArg(args, 'query') }),
        ...(after === undefined ? {} : { after: stringArg(args, 'after') }),
        ...(limit === undefined ? {} : { limit: integerArg(args, 'limit') }),
      })
      return snapshotJsonValue({
        items: page.items.map(({ id, revision, name, description }) => ({
          id, revision, name, ...(description === undefined ? {} : { description }),
        })),
        ...(page.nextAfter === undefined ? {} : { nextAfter: page.nextAfter }),
      })
    }, true),
    tool('workflow_nodes_list', 'List exact workflow NodeDefinitions, pure script runtimes, and DSH Tools visible in the calling Agent scope.', {}, async (_args, execution) => {
      const agentCapabilities = currentAgentCapabilities((ctx as AuthoringContext).subagents)
      return {
        nodes: ctx.workflowNodes.list().map(node => snapshotJsonValue({
          uses: `${node.type}@${node.version}`,
          title: node.title,
          description: node.description,
          role: node.role ?? 'regular',
          configSchema: node.configSchema as JsonValue,
          ...(node.defaultConfig === undefined ? {} : { defaultConfig: node.defaultConfig }),
          inputSchema: node.inputSchema as JsonValue,
          outputSchema: node.outputSchema as JsonValue,
          outputPorts: node.outputPorts,
          requiredOutputPorts: node.requiredOutputPorts ?? [],
          capabilities: node.capabilities,
          dependencyKinds: node.dependencyKinds ?? [],
          defaultRequirements: [
            ...node.capabilities.map(uses => ({ kind: 'capability', uses })),
            ...(node.defaultConfig === undefined ? [] : node.dependencies?.(node.defaultConfig) ?? []),
          ],
          retry: node.retry,
        })),
        scriptRuntimes: ctx.workflowScripts.list().map(runtime => snapshotJsonValue({
          uses: `${runtime.language}@${runtime.version}`,
          title: runtime.title,
          description: runtime.description,
          deterministic: runtime.deterministic,
        })),
        tools: (ctx as AuthoringContext).tools.schemas(execution.agent)
          .filter(schema => !schema.name.startsWith('workflow_'))
          .map(schema => snapshotJsonValue(schema)),
        agent: snapshotJsonValue({
          mode: 'current',
          capabilities: agentCapabilities,
          ...(agentCapabilities.outputSchema ? { structuredOutputSchema: DSH_STRUCTURED_OUTPUT_SCHEMA } : {}),
        }),
      }
    }, true),
    tool('workflow_draft_create', 'Create a workflow draft after materializing a lossless JSON snapshot. Drafts may be structurally incomplete.', {
      template: { ...templateProperty, required: true },
    }, async args => snapshotJsonValue(await ctx.workflowTemplates.createDraft(templateArg(args, 'template')))),
    tool('workflow_draft_read', 'Read the current immutable snapshot and CAS revision of a workflow draft.', {
      id: { ...idProperty, required: true },
    }, async args => snapshotJsonValue(await ctx.workflowTemplates.readDraft(stringArg(args, 'id'))), true),
    tool('workflow_draft_update', 'Replace a workflow draft using optimistic concurrency. Pass the exact expected revision returned by the last read or update.', {
      id: { ...idProperty, required: true },
      expectedRevision: { ...revisionProperty, required: true },
      template: { ...templateProperty, required: true },
    }, async args => snapshotJsonValue(await ctx.workflowTemplates.updateDraft(
      stringArg(args, 'id'),
      integerArg(args, 'expectedRevision'),
      templateArg(args, 'template'),
    ))),
    tool('workflow_draft_import', 'Create or CAS-update a workflow draft from a lossless JSON string. Use this for large templates that are unreliable as nested tool arguments.', {
      templateJson: { type: 'string', required: true },
      expectedRevision: revisionProperty,
    }, async args => {
      const template = templateJsonArg(args)
      const expectedRevision = optionalIntegerArg(args, 'expectedRevision')
      return snapshotJsonValue(await (expectedRevision === undefined
        ? ctx.workflowTemplates.createDraft(template)
        : ctx.workflowTemplates.updateDraft(template.metadata.id, expectedRevision, template)))
    }),
    tool('workflow_draft_validate', 'Validate the current draft by id. Provide inputs to also check readiness in the calling Agent scope.', {
      id: { ...idProperty, required: true },
      inputs: { type: 'object' },
    }, async (args, execution) => {
      const draft = await ctx.workflowTemplates.readDraft(stringArg(args, 'id'))
      return { revision: draft.revision, diagnostics: snapshotJsonValue(await validateTemplate(ctx, draft.template, args, execution)) }
    }, true),
    tool('workflow_validate', 'Check an exact published id + revision or a candidate template without running. Supply inputs to check readiness.', {
      id: idProperty, revision: revisionProperty, template: templateProperty, inputs: { type: 'object' },
    }, async (args, execution) => {
      const target = workflowTarget(args)
      if (target.type === 'inline') return { diagnostics: snapshotJsonValue(await validateTemplate(ctx, target.template, args, execution)) }
      const published = await ctx.workflowTemplates.getPublished(target.id, target.revision)
      const diagnostics = await validateTemplate(ctx, published.template, args, execution)
      return snapshotJsonValue(validationReport(`${target.id}@${target.revision}`, diagnostics) as unknown as JsonValue)
    }, true),
    tool('workflow_diff', 'Compare a candidate against the current draft and separate semantic, layout, node, and edge changes.', {
      id: { ...idProperty, required: true },
      candidate: { ...templateProperty, required: true },
    }, async args => snapshotJsonValue(await ctx.workflowTemplates.diff(stringArg(args, 'id'), templateArg(args, 'candidate'))), true),
    tool('workflow_publish', 'Publish an immutable revision only when full validation succeeds and the expected draft revision still matches.', {
      id: { ...idProperty, required: true },
      expectedRevision: { ...revisionProperty, required: true },
    }, async args => snapshotJsonValue(await ctx.workflowTemplates.publish(stringArg(args, 'id'), integerArg(args, 'expectedRevision')))),
    tool('workflow_draft_test', 'Validate and test a saved draft once by exact revision. Returns a persisted Run ID. Same template and inputs reuse the trial. Do not also run via CLI.', {
      id: { ...idProperty, required: true }, expectedRevision: { ...revisionProperty, required: true },
      inputs: { type: 'object', required: true }, allowLive: { type: 'boolean' }, idempotencyKey: keyProperty,
    }, async (args, execution) => {
      if (!execution.agent) throw new WorkflowAccessError('WORKFLOW_AUTHORITY_DENIED', 'A calling Agent is required')
      const draft = await ctx.workflowTemplates.readDraft(stringArg(args, 'id'))
      if (draft.revision !== integerArg(args, 'expectedRevision')) {
        throw new WorkflowAccessError('WORKFLOW_REVISION_CONFLICT', 'Draft changed. Read it again before testing.')
      }
      return runTarget(ctx, args, execution, { type: 'inline', template: draft.template }, draft.revision)
    }),
    tool('workflow_run', 'Run one exact published revision, or test an unsaved inline template. Use workflow_draft_test for a saved draft. External trials require explicit consent and allowLive.', {
      id: idProperty, revision: revisionProperty, template: templateProperty,
      inputs: { type: 'object', required: true }, idempotencyKey: keyProperty, allowLive: { type: 'boolean' },
    }, (args, execution) => runTarget(ctx, args, execution, workflowTarget(args))),
    tool('workflow_runs', 'Find recent run history without a Run ID, newest first. For the last failure use status failed. Includes drafts. Report runId verbatim, including dag-idem- IDs. For owned=false the summary is authoritative and full lookup is unavailable.', {
      id: idProperty, query: { type: 'string', maxLength: 256 },
      status: { type: 'string', enum: ['running', 'completed', 'failed', 'paused', 'cancelled'] },
      from: { type: 'integer', minimum: 0 }, through: { type: 'integer', minimum: 0 },
      limit: { type: 'integer', minimum: 1, maximum: 10 },
    }, async (args, execution) => {
      if (!execution.agent) throw new WorkflowAccessError('WORKFLOW_AUTHORITY_DENIED', 'A calling Agent is required')
      if (!ctx.dagWorkflowEngine.recentRuns) throw new WorkflowAccessError('WORKFLOW_HISTORY_UNAVAILABLE', 'History unavailable')
      const fields = objectArgs(args)
      const { id, query, status, from, through, limit } = fields
      if (Object.keys(fields).some(key => !['id', 'query', 'status', 'from', 'through', 'limit'].includes(key))
        || (query !== undefined && (typeof query !== 'string' || query.length > 256))
        || (status !== undefined && status !== 'failed' && status !== 'running' && status !== 'completed' && status !== 'paused' && status !== 'cancelled')
        || (limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 10))
        || (from !== undefined && (typeof from !== 'number' || !Number.isSafeInteger(from) || from < 0))
        || (through !== undefined && (typeof through !== 'number' || !Number.isSafeInteger(through) || through < 0))
        || (from !== undefined && through !== undefined && from > through)) {
        throw new WorkflowAccessError('WORKFLOW_REQUEST_INVALID', 'Invalid workflow history filters')
      }
      return ctx.dagWorkflowEngine.recentRuns({
        ...(id === undefined ? {} : { templateId: stringArg(args, 'id') }),
        ...(query === undefined ? {} : { query }), ...(status === undefined ? {} : { status }),
        ...(from === undefined ? {} : { from }), ...(through === undefined ? {} : { through }),
        ...(limit === undefined ? {} : { limit }),
      }, execution.agent)
    }, true),
    tool('workflow_run_get', 'Read an owned run. Pass runId verbatim (including dag-idem- IDs) OR an original client-supplied idempotencyKey. Skip for owned=false.', {
      runId: { type: 'string', minLength: 1, maxLength: 1024 }, idempotencyKey: keyProperty,
    }, async (args, execution) => {
      if (!execution.agent) throw new WorkflowAccessError('WORKFLOW_AUTHORITY_DENIED', 'A calling Agent is required')
      if (!ctx.dagWorkflowEngine.readRun) throw new WorkflowAccessError('WORKFLOW_HISTORY_UNAVAILABLE', 'Run lookup unavailable')
      const selector = objectArgs(args)
      const run = await ctx.dagWorkflowEngine.readRun({
        ...(selector.runId === undefined ? {} : { runId: stringArg(args, 'runId') }),
        ...(selector.idempotencyKey === undefined ? {} : { idempotencyKey: stringArg(args, 'idempotencyKey') }),
      }, execution.agent)
      return snapshotJsonValue(runReceipt(run, selector.idempotencyKey !== undefined, true) as unknown as JsonValue)
    }, true),
  ]
}

async function runTarget(
  ctx: Context, args: unknown, execution: DshToolRunContextLike, target: ReturnType<typeof workflowTarget>, draftRevision?: number,
) {
  const parent = execution.agent
  if (!parent) throw new WorkflowAccessError('WORKFLOW_AUTHORITY_DENIED', 'A calling Agent is required')
  const inputs = objectArg(args, 'inputs')
  const fields = objectArgs(args)
  let key = fields.idempotencyKey === undefined ? undefined : stringArg(args, 'idempotencyKey')
  if (target.type === 'inline') {
    const { template } = target
    checkTrialEffects(template, uses => ctx.workflowNodes.registry.resolve(uses)?.effects === 'deterministic', fields.allowLive === true)
    const diagnostics = await ctx.dagWorkflowEngine.validate(template, inputs, parent)
    if (diagnostics.some(item => item.severity === 'error')) {
      throw new WorkflowAccessError('WORKFLOW_VALIDATION_FAILED', 'Trial validation failed', { diagnostics })
    }
    key = trialKey(materializeWorkflowTemplate(template).semanticHash, inputs, key)
  }
  const run = await ctx.dagWorkflowEngine.start({
    target, inputs, parent, interruptionSignal: execution.signal,
    ...(target.type === 'inline' && draftRevision !== undefined
      ? { origin: { type: 'host', source: 'dsh', sourceRef: `draft:${target.template.metadata.id}@${draftRevision}` } } : {}),
    ...(key === undefined ? {} : { idempotencyKey: key }),
  })
  const result = await settleRun(run)
  return snapshotJsonValue(withRunHints({
    runId: result.runId, status: result.status,
    ...(draftRevision === undefined ? {} : { draftRevision }),
    ...(result.status === 'completed' ? { outputs: result.outputs } : { error: result.error }),
    ...('needsAttention' in result && result.needsAttention !== undefined ? { needsAttention: result.needsAttention } : {}),
  }) as unknown as JsonValue)
}

function workflowTarget(args: unknown) {
  const { id, template, revision } = objectArgs(args)
  if ((id === undefined) === (template === undefined)) throw new WorkflowAccessError('WORKFLOW_REQUEST_INVALID', 'Provide exactly one of id or template')
  if (id === undefined) {
    if (revision !== undefined) throw new WorkflowAccessError('WORKFLOW_REQUEST_INVALID', 'revision is valid only with id')
    return { type: 'inline' as const, template: templateArg(args, 'template') }
  }
  if (revision === undefined) throw new WorkflowAccessError('WORKFLOW_REVISION_REQUIRED', 'An explicit revision is required with id')
  return { type: 'published' as const, id: stringArg(args, 'id'), revision: integerArg(args, 'revision') }
}

function validateTemplate(ctx: Context, template: WorkflowTemplate, args: unknown, execution: DshToolRunContextLike) {
  if (objectArgs(args).inputs === undefined) return ctx.workflowTemplates.validate(template)
  if (execution.agent === undefined) throw new Error('Workflow run readiness requires a calling Agent')
  return ctx.dagWorkflowEngine.validate(template, objectArg(args, 'inputs'), execution.agent)
}

function tool(
  name: string,
  description: string,
  properties: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
  execute: (args: unknown, context: DshToolRunContextLike) => Promise<JsonValue>,
  concurrencySafe = false,
): DshWorkflowToolDefinition {
  const required = Object.entries(properties).filter(([, property]) => property.required === true).map(([key]) => key)
  const jsonProperties = Object.fromEntries(Object.entries(properties).map(([key, property]) => {
    const { required: _required, ...schema } = property
    return [key, schema]
  }))
  return {
    name,
    description,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: jsonProperties,
      ...(required.length === 0 ? {} : { required }),
    },
    output: {
      schema: objectOutput,
      render(_args, value) { return [{ type: 'text', text: renderWorkflowToolOutput(name, value) }] },
    },
    ...(concurrencySafe ? { isConcurrencySafe: () => true } : {}),
    async execute(args, context) {
      try { return snapshotJsonValue(await execute(snapshotJsonObject(args), context)) }
      catch (error) {
        const shape = workflowAccessErrorShape(error)
        if (!shape.hints) throw error
        throw Object.assign(new Error(stableJsonStringify(shape as unknown as JsonObject), { cause: error }), {
          code: shape.code, hints: shape.hints,
        })
      }
    },
  }
}

/** Keep Agent/Canvas handoff concise while preserving the complete structured value for DSH. */
export function renderWorkflowToolOutput(name: string, value: JsonValue): string {
  if (!isJsonObject(value)) return stableJsonStringify(value)
  if (name === 'workflow_draft_create' || name === 'workflow_draft_update' || name === 'workflow_draft_import') {
    const template = isJsonObject(value.template) ? value.template : undefined
    const metadata = template !== undefined && isJsonObject(template.metadata) ? template.metadata : undefined
    const id = typeof value.id === 'string' ? value.id : typeof metadata?.id === 'string' ? metadata.id : 'unknown'
    const title = typeof metadata?.name === 'string' ? metadata.name : id
    const revision = typeof value.revision === 'number' ? value.revision : '?'
    return [
      `工作流草稿已保存：${title}`,
      `草稿 ID：${id}`,
      `草稿修订：${revision}`,
      '下一步：校验该草稿；然后在 DSH 右下角打开“工作流”查看同一份 WorkflowTemplate。',
    ].join('\n')
  }
  if (name === 'workflow_publish') {
    return [
      `工作流已发布：${String(value.id ?? 'unknown')}`,
      `不可变修订：${String(value.revision ?? '?')}`,
      `来源草稿修订：${String(value.sourceDraftRevision ?? '?')}`,
      '运行时请明确引用该发布修订。',
    ].join('\n')
  }
  if (name === 'workflow_draft_validate' || name === 'workflow_validate') {
    if (value.ref !== undefined) return stableJsonStringify(value)
    const diagnostics = Array.isArray(value.diagnostics) ? value.diagnostics : []
    const errors = diagnostics.filter(item => isJsonObject(item) && item.severity === 'error').length
    const warnings = diagnostics.length - errors
    return diagnostics.length === 0
      ? `工作流校验通过${typeof value.revision === 'number' ? `（草稿修订 ${value.revision}）` : ''}：0 个错误，0 个警告。可以在画布中检查后再决定是否发布。`
      : [`${errors > 0 ? '工作流校验未通过' : '工作流校验通过，有警告'}：${errors} 个错误，${warnings} 个警告。`, stableJsonStringify({ diagnostics })].join('\n')
  }
  if (name === 'workflow_diff') {
    return [
      `工作流变更：语义${value.semanticChanged === true ? '已改变' : '未改变'}，布局${value.layoutChanged === true ? '已改变' : '未改变'}。`,
      stableJsonStringify(value),
    ].join('\n')
  }
  if (name === 'workflow_run' || name === 'workflow_draft_test') {
    const details: JsonObject = value.outputs === undefined
      ? {
          ...(value.hints === undefined ? {} : { hints: value.hints }),
          ...(value.error === undefined ? {} : { error: value.error }),
          ...(value.needsAttention === undefined ? {} : { needsAttention: value.needsAttention }),
        }
      : { outputs: value.outputs }
    return [
      `工作流运行${value.status === 'completed' ? '完成' : '结束'}：${String(value.status ?? 'unknown')}`,
      `运行 ID：${String(value.runId ?? 'unknown')}`,
      stableJsonStringify(details),
      '可在“工作流 → 运行与审计”中查看节点路径和持久化轨迹。',
    ].join('\n')
  }
  return stableJsonStringify(value)
}

async function settleRun(run: Awaited<ReturnType<Context['dagWorkflowEngine']['start']>>) {
  let result: Awaited<typeof run.result> | undefined
  let executionError: unknown
  try { result = await run.result } catch (error: unknown) { executionError = error }
  let disposalError: unknown
  try { await run.dispose() } catch (error: unknown) { disposalError = error }
  if (executionError !== undefined || disposalError !== undefined) {
    const errors = [executionError, disposalError].filter(error => error !== undefined)
    throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'workflow execution and disposal failed')
  }
  if (result === undefined) throw new Error('workflow result was not available')
  return result
}

function objectArgs(value: unknown): JsonObject {
  return snapshotJsonObject(value)
}

function objectArg(value: unknown, key: string): JsonObject {
  const field = objectArgs(value)[key]
  if (!isJsonObject(field)) throw new Error(`${key} must be an object`)
  return field
}

function stringArg(value: unknown, key: string): string {
  const field = objectArgs(value)[key]
  if (typeof field !== 'string' || field.length === 0) throw new Error(`${key} must be a non-empty string`)
  return field
}

function integerArg(value: unknown, key: string): number {
  const field = objectArgs(value)[key]
  if (typeof field !== 'number' || !Number.isSafeInteger(field) || field < 1) throw new Error(`${key} must be a positive safe integer`)
  return field
}

function optionalIntegerArg(value: unknown, key: string): number | undefined {
  const field = objectArgs(value)[key]
  return field === undefined ? undefined : integerArg(value, key)
}

function templateArg(value: unknown, key: string): WorkflowTemplate {
  return objectArg(value, key) as unknown as WorkflowTemplate
}

function templateJsonArg(value: unknown): WorkflowTemplate {
  const source = stringArg(value, 'templateJson')
  let parsed: unknown
  try { parsed = JSON.parse(source) } catch (error: unknown) {
    throw new Error(`templateJson must be valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  return snapshotJsonObject(parsed) as unknown as WorkflowTemplate
}

function loadWorkflowBuilderSkill(): Parameters<DshSkillRuntimeLike['register']>[0] {
  const directory = new URL('../../../skills/workflow-builder/', import.meta.url)
  const markdown = readFileSync(new URL('SKILL.md', directory), 'utf8')
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(markdown)
  if (match === null) throw new Error('workflow-builder SKILL.md is missing YAML frontmatter')
  const metadata: unknown = parse(match[1]!)
  if (!isJsonObject(metadata) || metadata.name !== 'workflow-builder'
    || typeof metadata.description !== 'string' || metadata.description.trim() === '') {
    throw new Error('workflow-builder SKILL.md frontmatter must define the workflow-builder name and a description')
  }
  return {
    name: metadata.name,
    description: metadata.description,
    source: 'bundled:agent-dag-workflow',
    content: markdown.slice(match[0].length),
    resourceBase: { kind: 'directory', path: fileURLToPath(directory) },
    invocation: { modelInvocable: true, userInvocable: true },
  }
}
