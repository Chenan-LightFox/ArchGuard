import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as plans from '../src/plans/build-plan'
import { buildScenarios } from '../src/plans/build-scenarios'

function input() {
  return {
    requirements: [{ id: 'REQ-01', title: '审计导出', description: '保存导出记录' }],
    tasks: [
      { id: 'T1', title: '导出服务', requirementIds: ['REQ-01'], predecessorIds: [], modulePaths: ['src/export/'], effortHours: 16, durationDays: null, hourlyRate: 100 },
      { id: 'T2', title: '验证', requirementIds: ['REQ-01'], predecessorIds: ['T1'], modulePaths: [], effortHours: 8, durationDays: null, hourlyRate: 100 },
    ],
    planningContext: { source: 'llm', originalDescription: '新增审计导出', assumptions: ['每天按 8 人时估算'], questions: ['确认导出格式'] },
  }
}

test('structured plans recompute metrics, retain context, and default duration from effort', () => {
  const plan = plans.buildStructuredPlan({ ...input(), metrics: { cost: 1 }, tasks: input().tasks.map((task) => ({ ...task, earliestStart: 999 })) })
  assert.equal(plan.metrics.effortHours, 24)
  assert.equal(plan.metrics.durationDays, 3)
  assert.equal(plan.metrics.cost, 2400)
  assert.deepEqual(plan.metrics.criticalPath, ['T1', 'T2'])
  assert.equal(plan.tasks[0].earliestStart, 0)
  assert.equal(plan.planningContext?.originalDescription, '新增审计导出')
})

test('missing labor rate and effort cannot publish; explicit zero is valid', () => {
  const draft = input()
  assert.throws(() => plans.buildStructuredPlan({ ...draft, tasks: [{ ...draft.tasks[0], hourlyRate: null }] }), /费率/)
  assert.throws(() => plans.buildStructuredPlan({ ...draft, tasks: [{ ...draft.tasks[0], effortHours: null }] }), /工时/)
  assert.equal(plans.buildStructuredPlan({ ...draft, tasks: draft.tasks.map((task) => ({ ...task, hourlyRate: 0 })) }).metrics.cost, 0)
})

test('all entry points reject malformed references, duplicate edges, cycles and unsafe paths', () => {
  const base = input()
  const invalid = [
    { ...base, requirements: [] },
    { ...base, tasks: [] },
    { ...base, tasks: [base.tasks[0], base.tasks[0]] },
    { ...base, tasks: [{ ...base.tasks[0], requirementIds: ['MISSING'] }] },
    { ...base, tasks: [{ ...base.tasks[0], predecessorIds: ['MISSING'] }] },
    { ...base, tasks: [base.tasks[0], { ...base.tasks[1], predecessorIds: ['T1', 'T1'] }] },
    { ...base, tasks: [{ ...base.tasks[0], predecessorIds: ['T2'] }, base.tasks[1]] },
    { ...base, tasks: [{ ...base.tasks[0], predecessorIds: ['T1'] }] },
    ...['../secret', '/root', 'C:\\secret', 'src//a', 'src/*', 'src/a\u0000'].map((path) => ({ ...base, tasks: [{ ...base.tasks[0], modulePaths: [path] }] })),
    ...[-1, Infinity, NaN, 1_000_001, '8', ''].map((value) => ({ ...base, tasks: [{ ...base.tasks[0], effortHours: value }] })),
    { ...base, tasks: [{ ...base.tasks[0], title: '  ' }] },
    { ...base, tasks: Array.from({ length: 1001 }, (_, index) => ({ ...base.tasks[0], id: `T${index}` })) },
  ]
  for (const value of invalid) assert.throws(() => plans.buildStructuredPlan(value))
  const csv = 'id,title,requirementIds,predecessorIds,effortHours,durationDays,hourlyRate,modulePaths\nT1,服务,REQ-01,,8,,100,src/\nT2,测试,REQ-01,T1|T1,8,,100,test/'
  assert.throws(() => plans.buildPlan('## REQ-01 导出', csv), /重复/)
})

test('recompute rejects malformed published tasks through the same validation', () => {
  const base = plans.buildStructuredPlan(input())
  assert.throws(() => plans.recomputePlan({ ...base, tasks: [{ ...base.tasks[0], modulePaths: ['../bad'] }] }), /路径/)
  assert.throws(() => plans.recomputePlan({ ...base, tasks: [base.tasks[0], { ...base.tasks[1], predecessorIds: ['T1', 'T1'] }] }), /重复/)
})

test('new baselines keep requirement IDs compatible with CSV scenarios and reject sub-millionth labor values', () => {
  const base = input()
  assert.throws(() => plans.buildStructuredPlan({ ...base, requirements: [{ ...base.requirements[0], id: 'R1' }], tasks: base.tasks.map((task) => ({ ...task, requirementIds: ['R1'] })) }), /REQ-/)
  assert.throws(() => plans.buildStructuredPlan({ ...base, tasks: [{ ...base.tasks[0], hourlyRate: 0.0000001 }] }), /6 位/)
  assert.throws(() => plans.buildStructuredPlan({ ...base, tasks: [{ ...base.tasks[0], effortHours: 0.0000001 }] }), /6 位/)
  const precise = plans.buildStructuredPlan({ ...base, tasks: [{ ...base.tasks[0], effortHours: 0.000001 }] })
  assert.equal(plans.recomputePlan(precise).metrics.durationDays, 0.000001 / 8)
})

test('removing the last task remains valid for candidate recomputation but not new baselines', () => {
  const baseline = plans.buildStructuredPlan(input())
  const candidate = { ...baseline, tasks: [] }
  assert.deepEqual(plans.recomputePlan(candidate).metrics, { effortHours: 0, durationDays: 0, cost: 0, criticalPath: [] })
  assert.throws(() => plans.buildStructuredPlan(candidate), /任务/)
})

test('scenario calculation preserves structured requirement prose without Markdown round trips', () => {
  const value = input()
  value.requirements[0].description = '未闭合示例\n```ts\n## REQ-GHOST 这只是正文'
  value.requirements.push({ id: 'REQ-02', title: '验证', description: '正文也可以包含 ## REQ-03 文本' })
  value.tasks[1].requirementIds = ['REQ-02']
  const baseline = plans.buildStructuredPlan(value)
  const csv = 'id,title,requirementIds,predecessorIds,effortHours,durationDays,hourlyRate,modulePaths\nT1,服务,REQ-01,,8,,100,\nT2,验证,REQ-02,T1,8,,100,'
  const result = buildScenarios(baseline, 1, { basePlanVersion: 1, acceptTasksCsv: csv, reduceTasksCsv: csv, deferTasksCsv: '' })
  assert.deepEqual(result.scenarios[0].plan.requirements, baseline.requirements)
  assert.deepEqual(result.scenarios[0].plan.planningContext, baseline.planningContext)
})
