import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { HttpException } from '@nestjs/common'
import type { RepositoryScanResult, ScenarioInputSet } from '@archguard/contracts'
import { detectArchitecture, parseArchitectureRules } from '../src/architecture/rules'
import { ActorResolver } from '../src/changes/actor'
import { ChangesController, SessionController } from '../src/changes/changes.module'
import { createProductionAdapters } from '../src/changes/production-adapters'
import { buildPlan } from '../src/plans/build-plan'
import { SqliteStore } from '../src/storage/sqlite-store'

const requirements = '## REQ-07 导出记录\n记录事件。'
const csv = [
  'id,title,requirementIds,predecessorIds,effortHours,durationDays,hourlyRate,modulePaths',
  'T1,导出服务,REQ-07,,16,,150,src/export/',
  'T2,验证,REQ-07,T1,16,,100,src/test/',
].join('\n')

function scanResult(): RepositoryScanResult {
  const graph = {
    files: ['src/export/a.ts', 'src/test/b.ts'],
    dependencies: [{ from: 'src/export/a.ts', to: 'src/test/b.ts', kind: 'import' as const, line: 1, specifier: '../test/b' }],
    unresolved: [],
    externalCount: 0,
    configurationWarnings: [],
    syntaxWarningFiles: [],
    computedImportCount: 0,
  }
  return {
    ...graph,
    commit: 'abc'.repeat(13),
    analyzerVersion: '1/ts-test',
    skippedFiles: 0,
    architecture: detectArchitecture(graph, parseArchitectureRules(undefined)),
  }
}

function responseOf(error: unknown): { code?: string } {
  return (error as HttpException).getResponse() as { code?: string }
}

const scenarios: ScenarioInputSet = {
  accept: {
    kind: 'accept',
    includedScope: ['REQ-07'],
    excludedScope: [],
    acceptanceCriteria: ['导出结果可审计'],
    taskDiffs: [{ taskId: 'T1', operation: 'modify', effortHours: 24 }],
    estimationInput: { source: '人工复核', ruleVersion: 'v1', basis: '基于代码依赖复核' },
  },
  reduce: {
    kind: 'reduce',
    includedScope: ['REQ-07'],
    excludedScope: ['审计展示'],
    acceptanceCriteria: ['只保存事件'],
    taskDiffs: [{ taskId: 'T1', operation: 'modify', effortHours: 18 }],
    estimationInput: { source: '人工复核', ruleVersion: 'v1', basis: '基于代码依赖复核' },
  },
  defer: {
    kind: 'defer',
    includedScope: ['REQ-07'],
    excludedScope: [],
    acceptanceCriteria: [],
    taskDiffs: [],
    estimationInput: { source: '人工复核', ruleVersion: 'v1', basis: '基于代码依赖复核' },
  },
}

test('default adapters complete analysis, confirmation, scenarios and snapshot approval flow', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'archguard-change-ui-'))
  process.env.ARCHGUARD_DATA_DIR = directory
  const store = new SqliteStore()
  try {
    const project = store.createProject({ name: '审批页面', repositoryUrl: 'https://github.com/example/demo.git' })
    store.createPlan(project.id, buildPlan(requirements, csv))
    const scan = store.enqueueScan(project.id, 'https://github.com/example/demo.git', 'HEAD', { layers: [], allowed: [] })
    store.claimScan(new Date().toISOString(), new Date(Date.now() + 60_000).toISOString())
    store.finishScan(scan.id, scanResult(), null)
    process.env.ARCHGUARD_ACTORS_JSON = JSON.stringify([
      { token: 'member-token', actorId: 'u-member', name: '成员甲', roles: ['member'], projects: [project.id] },
      { token: 'approver-token', actorId: 'u-approver', name: '审批乙', roles: ['member', 'approver'], projects: [project.id] },
    ])
    const actors = new ActorResolver()
    const adapters = createProductionAdapters()
    const changes = new ChangesController(store, actors, adapters.analysis, adapters.scenario)
    const session = new SessionController(actors)

    assert.deepEqual(session.current('Bearer approver-token').roles, ['member', 'approver'])
    // 无登录：未指定身份时使用第一个演示身份，未知身份仍然拒绝。
    assert.equal(session.current(undefined).id, 'u-member')
    assert.equal(session.current('u-approver').name, '审批乙')
    assert.deepEqual(session.identities().map(({ id }) => id), ['u-member', 'u-approver'])
    assert.throws(() => session.current('Bearer unknown-token'), (error: Error) => responseOf(error).code === 'NOT_AUTHENTICATED')

    const change = changes.create(project.id, 'Bearer member-token', {
      title: '修改导出服务', description: '修改导出服务并验证审计记录', basePlanVersion: 1, baseScanId: scan.id,
    })
    const analysis = await changes.addAnalysis(project.id, change.id, 'Bearer member-token', {})
    assert.equal(analysis.confirmedBy, null)
    assert.ok(analysis.impactTasks.some((task) => task.taskId === 'T1'))
    const confirmed = changes.confirmAnalysis(project.id, change.id, analysis.id, 'Bearer member-token', {
      expectedRevision: change.draftRevision,
      acknowledgedOpenItems: analysis.openItems,
    })
    assert.equal(confirmed.confirmedBy, 'u-member')
    assert.deepEqual(confirmed.openItems, [])

    const scenario = changes.addScenarios(project.id, change.id, 'Bearer member-token', scenarios)
    assert.equal(scenario.scenarios.accept.metrics.effortHours, 40)
    const submission = changes.submit(project.id, change.id, 'Bearer member-token', { selectedKind: 'accept' })
    assert.equal(submission.snapshotHash, createHash('sha256').update(JSON.stringify(submission.snapshot)).digest('hex'))

    const decided = changes.decide(project.id, change.id, 'Bearer approver-token', {
      decision: 'approved',
      comment: '通过',
      idempotencyKey: 'ui-flow',
      submissionId: submission.id,
      expectedSnapshotHash: submission.snapshotHash,
    })
    assert.equal(decided.publishedPlan?.version, 2)
  } finally {
    store.onModuleDestroy()
    rmSync(directory, { recursive: true, force: true })
  }
})
