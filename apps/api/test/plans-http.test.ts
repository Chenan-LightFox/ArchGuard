import 'reflect-metadata'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { NestFactory } from '@nestjs/core'
import type { EditablePlanInput } from '@archguard/contracts'
import { AppModule } from '../src/app.module'
import { LlmGateway, OpenAiCompatibleProvider } from '../src/llm/llm.module'
import { SqliteStore } from '../src/storage/sqlite-store'

test('planning HTTP: generation is a draft; editing, validation, legacy import and publication share a baseline', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'archguard-plans-http-'))
  const previous = process.env.ARCHGUARD_DATA_DIR
  const previousActors = process.env.ARCHGUARD_ACTORS_JSON
  process.env.ARCHGUARD_DATA_DIR = directory
  process.env.ARCHGUARD_ACTORS_JSON = JSON.stringify([
    { token: 'planner-token', actorId: 'u-planner', name: '计划员', roles: ['member'], projects: ['*'] },
  ])
  const app = await NestFactory.create(AppModule, { logger: false })
  app.setGlobalPrefix('api')
  try {
    const store = app.get(SqliteStore)
    const project = store.createProject({ name: '计划测试', repositoryUrl: 'https://github.com/example/plans' })
    const other = store.createProject({ name: '其他项目', repositoryUrl: 'https://github.com/example/other' })
    const foreignScan = store.enqueueScan(other.id, other.repositoryUrl, 'HEAD', { layers: [], allowed: [] })
    const provider = app.get(OpenAiCompatibleProvider)
    provider.complete = async () => JSON.stringify({
      requirements: [{ id: 'REQ-01', title: '导出审计', description: '保存导出记录' }],
      tasks: [{ id: 'T1', title: '实现审计', requirementIds: ['REQ-01'], predecessorIds: [], modulePaths: [], effortHours: 16, durationDays: null, hourlyRate: 999 }],
      assumptions: [], questions: ['确认格式'],
    })
    await app.listen(0, '127.0.0.1')
    const base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/projects/${project.id}/plan-versions`
    assert.equal((await fetch(base + '/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 401)
    const post = (path: string, body: unknown) => fetch(base + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer planner-token' }, body: JSON.stringify(body),
    })
    assert.equal((await post('/generate', { description: '导出审计' })).status, 409)
    app.get(LlmGateway).configure({ apiKey: 'test-only' })
    assert.equal((await post('/generate', { description: '审计', scanId: foreignScan.id })).status, 404)
    assert.equal((await post('/generate', { description: '' })).status, 400)
    const response = await post('/generate', { description: '用户需要导出审计记录' })
    if (response.status !== 200) assert.fail(`生成失败：${response.status} ${await response.text()}`)
    const draft = await response.json() as EditablePlanInput
    assert.equal(draft.tasks[0].hourlyRate, null)
    assert.equal(store.listPlans(project.id).length, 0)
    assert.equal((await post('/structured', draft)).status, 400)
    draft.tasks[0].title = '人工修改后的任务'
    draft.tasks[0].hourlyRate = 100
    draft.tasks[0].effortHours = 24
    const preview = await post('/structured/preview', { ...draft, metrics: { cost: 1 } })
    assert.equal(preview.status, 200)
    assert.equal((await preview.json()).metrics.cost, 2400)
    assert.equal(store.listPlans(project.id).length, 0)
    const published = await post('/structured', draft)
    assert.equal(published.status, 201)
    const version = await published.json()
    assert.equal(version.version, 1)
    assert.equal(version.tasks[0].title, '人工修改后的任务')
    assert.equal(version.metrics.durationDays, 3)
    assert.equal(store.getPlan(project.id, 1)?.planningContext?.originalDescription, '用户需要导出审计记录')
    const imported = await post('/preview', {
      requirementsMarkdown: '## REQ-01 导出审计\n保存导出记录',
      tasksCsv: 'id,title,requirementIds,predecessorIds,effortHours,durationDays,hourlyRate,modulePaths\nT1,导出,REQ-01,,8,,0,',
    })
    assert.equal(imported.status, 200)
    assert.equal((await imported.json()).metrics.cost, 0)
    assert.equal(store.listPlans(project.id).length, 1)
    provider.complete = async () => 'invalid'
    assert.equal((await post('/generate', { description: '审计' })).status, 502)
    assert.equal(store.listPlans(project.id).length, 1)
  } finally {
    await app.close()
    if (previous === undefined) delete process.env.ARCHGUARD_DATA_DIR
    else process.env.ARCHGUARD_DATA_DIR = previous
    if (previousActors === undefined) delete process.env.ARCHGUARD_ACTORS_JSON
    else process.env.ARCHGUARD_ACTORS_JSON = previousActors
    const resolved = join(tmpdir(), directory.split(/[\\/]/).at(-1)!)
    assert.equal(resolved, directory)
    rmSync(directory, { recursive: true, force: true })
  }
})
