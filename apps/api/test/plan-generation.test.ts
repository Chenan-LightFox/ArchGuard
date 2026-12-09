import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { RepositoryScanResult } from '@archguard/contracts'
import { LlmGateway, type LlmProvider, type LlmRequest } from '../src/llm/llm.module'
import { generatePlan } from '../src/plans/generate-plan'
import { buildStructuredPlan } from '../src/plans/build-plan'

export function modelDraft() {
  return {
    requirements: [{ id: 'REQ-01', title: '导出审计记录', description: '保存导出事件' }],
    tasks: [{ id: 'T1', title: '实现导出审计', requirementIds: ['REQ-01'], predecessorIds: [], modulePaths: ['src/export/', 'src/new-module/'], effortHours: 16, durationDays: null, hourlyRate: 999 }],
    assumptions: ['工时为初步估算'], questions: ['确认保留期限'], metrics: { cost: 9999 },
  }
}

function gateway() {
  const value = new LlmGateway()
  value.configure({ apiKey: 'test-only' })
  return value
}

function scan(files = ['src/export/service.ts']): RepositoryScanResult {
  return { files, dependencies: [], unresolved: [], externalCount: 0, configurationWarnings: [], syntaxWarningFiles: [], computedImportCount: 0, commit: 'a'.repeat(40), analyzerVersion: 'test', skippedFiles: 0 }
}

test('natural language reaches configured provider and produces editable estimates without invented rates or modules', async () => {
  let request: LlmRequest | undefined
  const provider: LlmProvider = { async complete(_connection, value) { request = value; return '```json\n' + JSON.stringify(modelDraft()) + '\n```' } }
  const result = await generatePlan(gateway(), provider, '需要支持导出审计记录')
  assert.ok(request?.messages.some((message) => message.content.includes('需要支持导出审计记录')))
  assert.ok(request?.signal)
  assert.equal(result.tasks[0].effortHours, 16)
  assert.equal(result.tasks[0].hourlyRate, null)
  assert.deepEqual(result.tasks[0].modulePaths, [])
  assert.equal(result.planningContext?.source, 'llm')
  assert.equal(result.planningContext?.originalDescription, '需要支持导出审计记录')
  assert.deepEqual(result.planningContext?.questions, ['确认保留期限'])
  assert.ok(result.planningContext?.assumptions.some((item) => item.includes('src/new-module/')))
  assert.equal('metrics' in result, false)
})

test('scan background is bounded and only paths in supplied inventory can become existing mappings', async () => {
  let prompt = ''
  const provider: LlmProvider = { async complete(_connection, request) { prompt = request.messages[1].content; return JSON.stringify(modelDraft()) } }
  const result = await generatePlan(gateway(), provider, '审计', { scanId: 'scan-1', result: scan() })
  assert.ok(prompt.includes('src/export/service.ts'))
  assert.deepEqual(result.tasks[0].modulePaths, ['src/export/'])
  assert.equal(result.planningContext?.scanId, 'scan-1')
  const many = Array.from({ length: 4000 }, (_, index) => `src/${index}/${'x'.repeat(160)}.ts`)
  const limited = await generatePlan(gateway(), provider, '审计', { scanId: 'scan-1', result: scan(many) })
  assert.ok(prompt.length < 80_000)
  assert.equal(limited.planningContext?.contextLimited, true)
})

test('generation rejects invalid or excessive model output, malformed references and cycles', async () => {
  const draft = modelDraft()
  for (const raw of [
    '不是 JSON', 'x'.repeat(300_001), '{}',
    JSON.stringify({ ...draft, tasks: [{ ...draft.tasks[0], predecessorIds: ['T1'] }] }),
    JSON.stringify({ ...draft, tasks: [{ ...draft.tasks[0], requirementIds: ['UNKNOWN'] }] }),
    JSON.stringify({ ...draft, tasks: [{ ...draft.tasks[0], effortHours: -1 }] }),
  ]) {
    await assert.rejects(generatePlan(gateway(), { async complete() { return raw } }, '审计'))
  }
  await assert.rejects(generatePlan(new LlmGateway(), { async complete() { throw new Error('不应调用') } }, '审计'), /配置/)
  await assert.rejects(generatePlan(gateway(), { async complete() { return '{}' } }, '   '), /需求/)
})

test('server coverage notices do not duplicate model assumptions and prevent publication', async () => {
  const payload = modelDraft()
  payload.assumptions = ['仓库背景覆盖有限：扫描存在缺口或文件、依赖清单已裁剪，请人工核对代码关联。']
  const result = await generatePlan(gateway(), { async complete() { return JSON.stringify(payload) } }, '审计', { scanId: 'scan-1', result: { ...scan(), skippedFiles: 1 } })
  assert.doesNotThrow(() => buildStructuredPlan({ ...result, tasks: result.tasks.map((task) => ({ ...task, hourlyRate: 0 })) }))
})
