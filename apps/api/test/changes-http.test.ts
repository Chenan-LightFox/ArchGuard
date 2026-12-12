import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { NestFactory } from '@nestjs/core'
import type { RepositoryScanResult } from '@archguard/contracts'
import { AppModule } from '../src/app.module'
import { buildPlan } from '../src/plans/build-plan'
import { detectArchitecture, parseArchitectureRules } from '../src/architecture/rules'
import { SqliteStore } from '../src/storage/sqlite-store'

const requirements = '## REQ-07 导出记录\n记录事件。'
const header = 'id,title,requirementIds,predecessorIds,effortHours,durationDays,hourlyRate,modulePaths'
const csv = [
  header,
  'T1,导出服务,REQ-07,,16,,150,src/export/',
  'T2,验证,REQ-07,T1,16,,100,src/test/',
  'T3,并行,REQ-07,,40,5,100,',
].join('\n')

function scanResult(commit: string): RepositoryScanResult {
  const graph = {
    files: ['src/export/a.ts', 'src/test/b.ts'],
    dependencies: [{ from: 'src/export/a.ts', to: 'src/test/b.ts', kind: 'import' as const, line: 1, specifier: '../test/b' }],
    unresolved: [], externalCount: 0, configurationWarnings: [], syntaxWarningFiles: [], computedImportCount: 0,
  }
  return { ...graph, commit, analyzerVersion: '1/ts-test', skippedFiles: 0, architecture: detectArchitecture(graph, parseArchitectureRules(undefined)) }
}

async function request(base: string, path: string, init?: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(base + path, init)
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) as Record<string, unknown> : {} }
}

test('real HTTP integration: auth, submit, decide, and report', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'archguard-http-'))
  process.env.ARCHGUARD_DATA_DIR = directory
  const store = new SqliteStore()
  const project = store.createProject({ name: 'HTTP 集成', repositoryUrl: 'https://github.com/example/demo.git' })
  store.createPlan(project.id, buildPlan(requirements, csv))
  const scan = store.enqueueScan(project.id, 'https://github.com/example/demo.git', 'HEAD', { layers: [], allowed: [] })
  store.claimScan(new Date().toISOString(), new Date(Date.now() + 60_000).toISOString())
  store.finishScan(scan.id, scanResult('abc'.repeat(13)), null)
  store.onModuleDestroy()
  process.env.ARCHGUARD_ACTORS_JSON = JSON.stringify([
    { token: 'member-token', actorId: 'u-member', name: '成员甲', roles: ['member'], projects: [project.id] },
    { token: 'approver-token', actorId: 'u-approver', name: '审批乙', roles: ['member', 'approver'], projects: [project.id] },
  ])
  process.env.ARCHGUARD_ENABLE_DEMO_FIXTURES = '1'

  const app = await NestFactory.create(AppModule)
  app.setGlobalPrefix('api')
  try {
    await app.listen(0, '127.0.0.1')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EPERM' || code === 'EACCES') {
      t.skip(`本沙箱禁止监听 127.0.0.1（${code}），跳过真实 HTTP 集成测试。`)
      await app.close()
      rmSync(directory, { recursive: true, force: true })
      return
    }
    throw error
  }

  const port = (app.getHttpServer().address() as AddressInfo).port
  const base = `http://127.0.0.1:${port}`
  try {
    // Both merged change-analysis and scenario-preview routes must remain available.
    const preview = await request(base, `/api/projects/${project.id}/plan-versions/1/scenarios/preview`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ basePlanVersion: 1, acceptTasksCsv: csv, reduceTasksCsv: csv, deferTasksCsv: '' }),
    })
    assert.equal(preview.status, 200)

    // 无登录：身份由 X-ArchGuard-Actor 选择，不带时为默认身份。
    const identities = await fetch(`${base}/api/identities`).then((response) => response.json()) as { id: string }[]
    assert.deepEqual(identities.map(({ id }) => id), ['u-member', 'u-approver'])
    assert.equal((await request(base, '/api/session')).body.id, 'u-member')
    assert.equal((await request(base, '/api/session', { headers: { 'X-ArchGuard-Actor': 'u-approver' } })).body.id, 'u-approver')
    assert.equal((await request(base, '/api/session', { headers: { 'X-ArchGuard-Actor': 'nobody' } })).status, 401)
    assert.deepEqual((preview.body.scenarios as { kind: string }[]).map(({ kind }) => kind), ['accept', 'reduce', 'defer'])

    const analysisRequest = await request(base, `/api/projects/${project.id}/change-analyses`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ description: 'REQ-07 导出记录', scanId: scan.id, planVersion: 1 }),
    })
    assert.equal(analysisRequest.status, 202)
    assert.equal(analysisRequest.body.status, 'queued')
    const analysisDetail = await request(base, `/api/projects/${project.id}/change-analyses/${analysisRequest.body.id}`)
    assert.equal(analysisDetail.status, 200)
    assert.equal(analysisDetail.body.id, analysisRequest.body.id)

    const unauth = await request(base, `/api/projects/${project.id}/change-requests`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-ArchGuard-Actor': 'nobody' },
      body: JSON.stringify({ title: 'x', description: '', basePlanVersion: 1, baseScanId: scan.id }),
    })
    assert.equal(unauth.status, 401)

    const auth = (token: string) => ({ Authorization: `Bearer ${token}` })
    const currentSession = await request(base, '/api/session', { headers: auth('member-token') })
    assert.equal(currentSession.status, 200)
    assert.equal(currentSession.body.name, '成员甲')
    const created = await request(base, `/api/projects/${project.id}/change-requests`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...auth('member-token') },
      body: JSON.stringify({ title: '新增导出审计记录', description: '演示', basePlanVersion: 1, baseScanId: scan.id }),
    })
    assert.equal(created.status, 201)
    const changeId = created.body.id as string

    assert.equal((await request(base, `/api/projects/${project.id}/change-requests/${changeId}/analyses`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...auth('member-token') }, body: '{}',
    })).status, 201)
    const scenarioBody = {
      accept: { kind: 'accept', includedScope: ['REQ-07'], excludedScope: [], acceptanceCriteria: ['写入成功'], taskDiffs: [{ taskId: 'T4', operation: 'add', title: '审计', requirementIds: ['REQ-07'], effortHours: 8, durationDays: 1, hourlyRate: 120 }], estimationInput: { source: 's', ruleVersion: 'v1', basis: 'b' } },
      reduce: { kind: 'reduce', includedScope: ['REQ-07'], excludedScope: [], acceptanceCriteria: [], taskDiffs: [{ taskId: 'T1', operation: 'modify', effortHours: 22 }], estimationInput: { source: 's', ruleVersion: 'v1', basis: 'b' } },
      defer: { kind: 'defer', includedScope: ['REQ-07'], excludedScope: [], acceptanceCriteria: [], taskDiffs: [], estimationInput: { source: 's', ruleVersion: 'v1', basis: 'b' } },
    }
    assert.equal((await request(base, `/api/projects/${project.id}/change-requests/${changeId}/scenarios`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...auth('member-token') }, body: JSON.stringify(scenarioBody),
    })).status, 201)

    const submitted = await request(base, `/api/projects/${project.id}/change-requests/${changeId}/submit`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...auth('member-token') }, body: JSON.stringify({ selectedKind: 'accept' }),
    })
    assert.equal(submitted.status, 200)
    const submission = submitted.body as unknown as { id: string; snapshot: unknown; snapshotHash: string }
    assert.equal(submission.snapshotHash, createHash('sha256').update(JSON.stringify(submission.snapshot)).digest('hex'))

    const missing = await request(base, `/api/projects/${project.id}/change-requests/${changeId}/decisions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...auth('approver-token') },
      body: JSON.stringify({ decision: 'approved', idempotencyKey: 'http-1', comment: '' }),
    })
    assert.equal(missing.status, 400)

    const wrongHash = await request(base, `/api/projects/${project.id}/change-requests/${changeId}/decisions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...auth('approver-token') },
      body: JSON.stringify({ decision: 'approved', idempotencyKey: 'http-1', comment: '', submissionId: submission.id, expectedSnapshotHash: 'f'.repeat(64) }),
    })
    assert.equal(wrongHash.status, 409)

    const decision = await request(base, `/api/projects/${project.id}/change-requests/${changeId}/decisions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...auth('approver-token') },
      body: JSON.stringify({ decision: 'approved', idempotencyKey: 'http-1', comment: '通过', submissionId: submission.id, expectedSnapshotHash: submission.snapshotHash }),
    })
    assert.equal(decision.status, 200)
    assert.equal((decision.body as unknown as { decision: { publishedPlanVersion: number } }).decision.publishedPlanVersion, 2)

    const report = await request(base, `/api/projects/${project.id}/change-requests/${changeId}/report?submissionId=${submission.id}`, { headers: auth('member-token') })
    assert.equal(report.status, 200)
    assert.equal((report.body as unknown as { published: { planVersion: number } }).published.planVersion, 2)
    assert.ok(!JSON.stringify(report.body).includes('member-token'))

    // 延期方案：批准后登记待办，正式排期后才能记录实施。
    const deferredCreated = await request(base, `/api/projects/${project.id}/change-requests`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...auth('member-token') },
      body: JSON.stringify({ title: '延期导出审计', description: '演示延期', basePlanVersion: 2, baseScanId: scan.id }),
    })
    assert.equal(deferredCreated.status, 201)
    const deferredChangeId = deferredCreated.body.id as string
    assert.equal((await request(base, `/api/projects/${project.id}/change-requests/${deferredChangeId}/analyses`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...auth('member-token') }, body: '{}',
    })).status, 201)
    const emptyScheme = (kind: string) => ({
      kind, includedScope: ['REQ-07'], excludedScope: [], acceptanceCriteria: [], taskDiffs: [],
      estimationInput: { source: 's', ruleVersion: 'v1', basis: 'b' },
    })
    assert.equal((await request(base, `/api/projects/${project.id}/change-requests/${deferredChangeId}/scenarios`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...auth('member-token') },
      body: JSON.stringify({ accept: emptyScheme('accept'), reduce: emptyScheme('reduce'), defer: emptyScheme('defer') }),
    })).status, 201)
    const deferredSubmitted = await request(base, `/api/projects/${project.id}/change-requests/${deferredChangeId}/submit`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...auth('member-token') }, body: JSON.stringify({ selectedKind: 'defer' }),
    })
    assert.equal(deferredSubmitted.status, 200)
    const deferredSubmission = deferredSubmitted.body as unknown as { id: string; snapshot: unknown; snapshotHash: string }
    const deferredDecision = await request(base, `/api/projects/${project.id}/change-requests/${deferredChangeId}/decisions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...auth('approver-token') },
      body: JSON.stringify({
        decision: 'approved', idempotencyKey: 'http-defer', comment: '延后',
        submissionId: deferredSubmission.id, expectedSnapshotHash: deferredSubmission.snapshotHash,
      }),
    })
    assert.equal(deferredDecision.status, 200)
    const deferredItem = (deferredDecision.body as unknown as { deferredItem: { id: string; schedulingStatus: string } }).deferredItem
    assert.equal(deferredItem.schedulingStatus, 'pending')

    const deferredList = await request(base, `/api/projects/${project.id}/change-requests/${deferredChangeId}/deferred-items`, { headers: auth('member-token') })
    assert.equal(deferredList.status, 200)
    assert.equal((deferredList.body as unknown as unknown[]).length, 1)

    const scheduled = await request(base, `/api/projects/${project.id}/change-requests/${deferredChangeId}/deferred-items/${deferredItem.id}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json', ...auth('member-token') },
      body: JSON.stringify({ scheduledAt: '2027-01-04T00:00:00.000Z' }),
    })
    assert.equal(scheduled.status, 200)
    assert.equal((scheduled.body as unknown as { schedulingStatus: string }).schedulingStatus, 'scheduled')
    assert.equal((scheduled.body as unknown as { scheduledBy: string }).scheduledBy, 'u-member')

    const deferredReport = await request(base, `/api/projects/${project.id}/change-requests/${deferredChangeId}/report`, { headers: auth('member-token') })
    assert.equal(deferredReport.status, 200)
    assert.ok(!(deferredReport.body as unknown as { limitations: string[] }).limitations.some((line) => line.includes('尚未正式排期')))

    const deferredImplementation = await request(base, `/api/projects/${project.id}/change-requests/${deferredChangeId}/implementation-checks`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...auth('member-token') },
      body: JSON.stringify({ submissionId: deferredSubmission.id, status: 'in_progress' }),
    })
    assert.equal(deferredImplementation.status, 200)
  } finally {
    await app.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
