import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HttpException } from '@nestjs/common'
import { test } from 'node:test'
import type { RepositoryScanResult, ScenarioInput } from '@archguard/contracts'
import { ActorResolver } from '../src/changes/actor'
import { aiReviewOpenItems, toAnalysisAiReview, type ImpactReviewInput, type ImpactReviewOutcome } from '../src/changes/ai-impact-review'
import { ChangesController, type AiImpactReviewer } from '../src/changes/changes.module'
import { createProductionAdapters, diffsFromTasksCsv, normalizeScenarioInputs } from '../src/changes/production-adapters'
import { buildPlan } from '../src/plans/build-plan'
import { detectArchitecture, parseArchitectureRules } from '../src/architecture/rules'
import { SqliteStore } from '../src/storage/sqlite-store'

const requirements = '## REQ-07 导出记录\n记录事件。'
const header = 'id,title,requirementIds,predecessorIds,effortHours,durationDays,hourlyRate,modulePaths'
const baselineRows = [
  'T1,导出服务,REQ-07,,16,2,150,src/export/',
  'T2,验证,REQ-07,T1,16,2,100,src/test/',
  'T3,并行,REQ-07,,40,5,100,',
]
const csv = [header, ...baselineRows].join('\n')

function scanResult(): RepositoryScanResult {
  const graph = {
    files: ['src/export/a.ts', 'src/test/b.ts'],
    dependencies: [{ from: 'src/export/a.ts', to: 'src/test/b.ts', kind: 'import' as const, line: 1, specifier: '../test/b' }],
    unresolved: [], externalCount: 0, configurationWarnings: [], syntaxWarningFiles: [], computedImportCount: 0,
  }
  return { ...graph, commit: 'abc'.repeat(13), analyzerVersion: '1/ts-test', skippedFiles: 0, architecture: detectArchitecture(graph, parseArchitectureRules(undefined)) }
}

function codeOf(error: unknown): string | undefined {
  return ((error as HttpException).getResponse?.() as { code?: string } | undefined)?.code ?? (error as { code?: string }).code
}

function scheme(kind: 'accept' | 'reduce' | 'defer', extra: Partial<ScenarioInput> = {}): ScenarioInput {
  return {
    kind, includedScope: ['REQ-07'], excludedScope: [], acceptanceCriteria: ['导出成功'], taskDiffs: [],
    estimationInput: { source: '团队估算', ruleVersion: 'v1', basis: '逐项估算' }, ...extra,
  }
}

test('task CSV converts to the minimal diff against the baseline', () => {
  const baseline = buildPlan(requirements, csv)
  assert.deepEqual(diffsFromTasksCsv(baseline, csv), [])
  const edited = [
    header,
    'T1,导出服务,REQ-07,,24,2,150,src/export/',
    'T2,验证,REQ-07,T1,16,2,100,src/test/',
    'T4,审计,REQ-07,T1,8,1,120,src/audit/',
  ].join('\n')
  assert.deepEqual(diffsFromTasksCsv(baseline, edited), [
    { taskId: 'T3', operation: 'remove' },
    { taskId: 'T1', operation: 'modify', effortHours: 24 },
    {
      taskId: 'T4', operation: 'add', title: '审计', requirementIds: ['REQ-07'], predecessorIds: ['T1'],
      modulePaths: ['src/audit/'], effortHours: 8, durationDays: 1, hourlyRate: 120,
    },
  ])
  assert.throws(() => diffsFromTasksCsv(baseline, `${header}\nT9,坏任务,REQ-99,,8,1,100,`), (error) => codeOf(error) === 'VALIDATION_ERROR')

  const input = { accept: scheme('accept', { tasksCsv: edited }), reduce: scheme('reduce', { tasksCsv: '  ' }), defer: scheme('defer') }
  const normalized = normalizeScenarioInputs(baseline, input)
  assert.equal(normalized.accept.taskDiffs.length, 3)
  assert.equal('tasksCsv' in normalized.accept, false)
  assert.equal('tasksCsv' in normalized.reduce, false)
  assert.throws(() => normalizeScenarioInputs(baseline, {
    ...input, accept: scheme('accept', { tasksCsv: edited, taskDiffs: [{ taskId: 'T1', operation: 'remove' }] }),
  }), (error) => codeOf(error) === 'VALIDATION_ERROR')
})

test('AI open items cover every verdict that needs a human decision', () => {
  const review = toAnalysisAiReview({
    inventoryComplete: true,
    result: {
      matchedRequirementIds: [], coverageLimited: false, coverageWarnings: [], candidates: [], affectedTasks: [], affectedFiles: [], evidence: [],
      aiCandidates: [
        { taskId: 'T1', classification: 'change', verdict: 'affected', rationale: '直接修改', evidenceIds: [] },
        { taskId: 'T2', classification: 'review', verdict: 'unaffected', rationale: '只读', evidenceIds: [] },
        { taskId: 'T3', classification: 'review', rationale: '缺少信息', evidenceIds: [] },
      ],
      aiUpstreamImpacts: [{ taskId: 'T0', title: '前置', relation: 'predecessor', verdict: 'affected', rationale: '接口变化' } as never],
      newRequirements: [{ id: 'NEW-1', title: '审计查询', description: '按时间查询', rationale: '描述提到查询', startingPoint: true, requiresArchitectureReview: true }],
      aiWarnings: ['仓库较大'],
      confirmedTaskIds: [],
    },
  }, 'u-member', '2026-01-01T00:00:00.000Z')
  assert.deepEqual(review.candidates.map((item) => item.verdict), ['affected', 'unaffected', 'uncertain'])
  const items = aiReviewOpenItems(review)
  assert.equal(items.length, 5)
  assert.ok(items.some((item) => item.includes('T2') && item.includes('不受影响')))
  assert.ok(items.some((item) => item.includes('T3') && item.includes('无法判断')))
  assert.ok(items.some((item) => item.includes('T0')))
  assert.ok(items.some((item) => item.includes('NEW-1')))
  assert.ok(items.some((item) => item.includes('仓库较大')))
  assert.ok(!items.some((item) => item.includes('任务 T1 ')))
})

test('change request flow: AI review, CSV preview without saving, and deferred future estimate', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'archguard-workflow-'))
  process.env.ARCHGUARD_DATA_DIR = directory
  const store = new SqliteStore()
  t.after(() => {
    store.onModuleDestroy()
    rmSync(directory, { recursive: true, force: true })
  })
  const project = store.createProject({ name: '工作流', repositoryUrl: 'https://github.com/example/demo.git' })
  store.createPlan(project.id, buildPlan(requirements, csv))
  const scan = store.enqueueScan(project.id, 'https://github.com/example/demo.git', 'HEAD', { layers: [], allowed: [] })
  store.claimScan(new Date().toISOString(), new Date(Date.now() + 60_000).toISOString())
  store.finishScan(scan.id, scanResult(), null)
  const actors = new ActorResolver(JSON.stringify([
    { token: 'member-token', actorId: 'u-member', name: '成员甲', roles: ['member'], projects: [project.id] },
  ]))
  const { analysis, scenario } = createProductionAdapters()
  const auth = 'Bearer member-token'

  let configured = false
  const calls: ImpactReviewInput[] = []
  const reviewer: AiImpactReviewer = {
    configured: () => configured,
    review: async (input): Promise<ImpactReviewOutcome> => {
      calls.push(input)
      return {
        inventoryComplete: false,
        result: {
          matchedRequirementIds: ['REQ-07'], coverageLimited: false, coverageWarnings: [], candidates: [], affectedTasks: [],
          affectedFiles: [], evidence: [], confirmedTaskIds: [],
          aiCandidates: [{ taskId: 'T2', classification: 'review', verdict: 'unaffected', rationale: '测试不读导出字段', evidenceIds: [] }],
          aiWarnings: ['只提交了相关部分'],
        },
      }
    },
  }

  const withoutAi = new ChangesController(store, actors, analysis, scenario)
  const changes = new ChangesController(store, actors, analysis, scenario, reviewer)
  const created = changes.create(project.id, auth, { title: '导出加字段', description: 'REQ-07 导出记录增加操作人', basePlanVersion: 1, baseScanId: scan.id })

  await assert.rejects(withoutAi.addAnalysis(project.id, created.id, auth, { aiReview: true }), (error) => codeOf(error) === 'NOT_READY')
  await assert.rejects(changes.addAnalysis(project.id, created.id, auth, { aiReview: true }), (error) => codeOf(error) === 'NOT_READY')
  await assert.rejects(changes.addAnalysis(project.id, created.id, auth, { aiReview: 'yes' }), (error) => codeOf(error) === 'VALIDATION_ERROR')
  configured = true

  const reviewed = await changes.addAnalysis(project.id, created.id, auth, { aiReview: true })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].planVersion, 1)
  assert.equal(calls[0].scanId, scan.id)
  assert.equal(reviewed.aiReview?.reviewedBy, 'u-member')
  assert.equal(reviewed.aiReview?.inventoryComplete, false)
  assert.ok(reviewed.openItems.some((item) => item.includes('T2') && item.includes('不受影响')))
  assert.ok(reviewed.openItems.some((item) => item.includes('只提交了相关部分')))
  // 复核结果随分析版本持久化。
  assert.deepEqual(changes.listAnalyses(project.id, created.id, auth)[0].aiReview, reviewed.aiReview)
  // 不要求 AI 复核时仍是纯确定性分析。
  const plain = await changes.addAnalysis(project.id, created.id, auth, {})
  assert.equal(plain.aiReview, null)
  assert.equal(calls.length, 1)

  const current = store.getChangeRequest(project.id, created.id)!
  changes.confirmAnalysis(project.id, created.id, plain.id, auth, { expectedRevision: current.draftRevision, acknowledgedOpenItems: plain.openItems })

  const acceptCsv = [header, 'T1,导出服务,REQ-07,,24,2,150,src/export/', ...baselineRows.slice(1)].join('\n')
  const futureCsv = [header, ...baselineRows, 'T4,操作人报表,REQ-07,T1,12,2,120,src/export/'].join('\n')
  const body = {
    accept: scheme('accept', { tasksCsv: acceptCsv }),
    reduce: scheme('reduce', { taskDiffs: [{ taskId: 'T1', operation: 'modify', effortHours: 20 }] }),
    defer: scheme('defer', { tasksCsv: futureCsv }),
  }
  const preview = changes.previewScenarios(project.id, created.id, auth, body)
  assert.deepEqual(preview.scenarios.accept.taskDiffs, [{ taskId: 'T1', operation: 'modify', effortHours: 24 }])
  assert.deepEqual(preview.scenarios.accept.deltas, { effortHours: 8, durationDays: 0, cost: 1200 })
  assert.deepEqual(preview.scenarios.defer.deltas, { effortHours: 0, durationDays: 0, cost: 0 })
  // 未来暂估只计算推迟的那部分工作（T4），而不是整份基线。
  assert.deepEqual(preview.scenarios.defer.futureEstimate, { effortHours: 12, cost: 1440, durationDays: 0 })
  assert.equal(changes.listScenarios(project.id, created.id, auth).length, 0)

  const saved = changes.addScenarios(project.id, created.id, auth, { ...body, defer: scheme('defer') })
  assert.equal(changes.listScenarios(project.id, created.id, auth).length, 1)
  // 延期方案未填写任务时，沿用接受方案的差异作为未来暂估。
  assert.deepEqual(saved.scenarios.defer.futureEstimate, { effortHours: 8, cost: 1200, durationDays: 0 })
  assert.ok(saved.scenarios.defer.risks.some((risk) => risk.includes('排期')))
})
