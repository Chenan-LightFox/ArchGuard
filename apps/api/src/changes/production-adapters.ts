import type {
  AnalysisDraft,
  FutureEstimate,
  ImpactTask,
  PlanDraft,
  PlanTask,
  ScenarioDraft,
  ScenarioInput,
  ScenarioInputSet,
  ScenarioScheme,
  ScenarioTaskDiff,
} from '@archguard/contracts'
import { buildPlanFromRequirements, recomputePlan } from '../plans/build-plan'
import { analyzeChange } from './analyze-change'
import type { AnalysisAdapter, AnalysisContext, ScenarioAdapter, ScenarioContext } from './adapters'
import { fail } from './errors'

function planFromContext(context: AnalysisContext): PlanDraft {
  if (!context.baselinePlan) fail('NOT_FOUND', 404, '找不到变更申请的基线计划。')
  return context.baselinePlan
}

function scanFromContext(context: AnalysisContext) {
  if (!context.baselineScan?.result) fail('NOT_FOUND', 404, '找不到变更申请的基线扫描结果。')
  return context.baselineScan.result
}

export class DeterministicAnalysisAdapter implements AnalysisAdapter {
  analyze(context: AnalysisContext): AnalysisDraft {
    const baseline = planFromContext(context)
    const scan = scanFromContext(context)
    const result = analyzeChange({
      description: context.changeRequest.description,
      scanId: context.changeRequest.baseScanId,
      planVersion: context.changeRequest.basePlanVersion,
    }, scan, { ...baseline, version: context.changeRequest.basePlanVersion, createdAt: context.changeRequest.createdAt })
    if (!result.affectedTasks.length) {
      fail('VALIDATION_ERROR', 400, '没有从变更描述中识别到可关联的现有任务，请补充需求或代码路径后重试。')
    }
    const taskById = new Map(baseline.tasks.map((task) => [task.id, task]))
    const impactTasks: ImpactTask[] = result.affectedTasks.map((task) => ({
      taskId: task.taskId,
      category: task.classification,
      reasons: task.evidenceIds.map((id) => result.evidence.find((item) => item.id === id)?.description ?? id),
    }))
    const confirmedMappings = Object.fromEntries(result.affectedTasks.map((task) => [
      task.taskId,
      taskById.get(task.taskId)?.modulePaths ?? [],
    ]))
    const openItems = [
      ...result.coverageWarnings.map((warning) => `扫描覆盖限制：${warning}`),
      ...result.affectedTasks
        .filter((task) => task.classification === 'review')
        .map((task) => `任务 ${task.taskId} 为关联候选，需要人工核实实际影响。`),
    ]
    return {
      baselinePlanVersion: context.changeRequest.basePlanVersion,
      baselineScanId: context.changeRequest.baseScanId,
      confirmedMappings,
      impactTasks,
      impactPaths: result.affectedTasks.map((task) => task.path),
      evidenceRefs: result.evidence.map((item) => item.id),
      openItems: [...new Set(openItems)],
      confirmedBy: null,
    }
  }
}

function round(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000
}

function sameList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index])
}

/**
 * 把某个方案的完整任务 CSV 换算成相对基线的任务差异。
 * CSV 与计划导入使用同一表头和校验；基线里有、CSV 里没有的任务视为删除。
 */
export function diffsFromTasksCsv(baseline: PlanDraft, csv: string): ScenarioTaskDiff[] {
  let candidate: PlanDraft
  try {
    candidate = buildPlanFromRequirements(baseline.requirements, csv)
  } catch (error) {
    fail('VALIDATION_ERROR', 400, (error as Error).message)
  }
  const before = new Map(baseline.tasks.map((task) => [task.id, task]))
  const after = new Map(candidate.tasks.map((task) => [task.id, task]))
  const diffs: ScenarioTaskDiff[] = []
  for (const task of baseline.tasks) {
    if (!after.has(task.id)) diffs.push({ taskId: task.id, operation: 'remove' })
  }
  for (const task of candidate.tasks) {
    const original = before.get(task.id)
    if (!original) {
      diffs.push({
        taskId: task.id, operation: 'add', title: task.title, requirementIds: task.requirementIds,
        predecessorIds: task.predecessorIds, modulePaths: task.modulePaths, effortHours: task.effortHours,
        durationDays: task.durationDays, hourlyRate: task.hourlyRate,
      })
      continue
    }
    const diff: ScenarioTaskDiff = { taskId: task.id, operation: 'modify' }
    const listFields = ['requirementIds', 'predecessorIds', 'modulePaths'] as const
    const numberFields = ['effortHours', 'durationDays', 'hourlyRate'] as const
    if (task.title !== original.title) diff.title = task.title
    for (const field of listFields) if (!sameList(task[field], original[field])) diff[field] = task[field]
    for (const field of numberFields) if (task[field] !== original[field]) diff[field] = task[field]
    if (Object.keys(diff).length > 2) diffs.push(diff)
  }
  return diffs
}

/** 统一方案输入：tasksCsv 换算为 taskDiffs，二者不能同时提供。 */
export function normalizeScenarioInputs(baseline: PlanDraft | undefined, input: ScenarioInputSet): ScenarioInputSet {
  const kinds = ['accept', 'reduce', 'defer'] as const
  const result = { ...input }
  for (const kind of kinds) {
    const scheme = input[kind]
    if (scheme.tasksCsv === undefined) continue
    if (typeof scheme.tasksCsv !== 'string' || scheme.tasksCsv.length > 250_000) {
      fail('VALIDATION_ERROR', 400, `${kind} 方案的任务 CSV 无效或超过 250,000 个字符。`)
    }
    if (!scheme.tasksCsv.trim()) {
      const { tasksCsv: _ignored, ...rest } = scheme
      result[kind] = rest
      continue
    }
    if (Array.isArray(scheme.taskDiffs) && scheme.taskDiffs.length) {
      fail('VALIDATION_ERROR', 400, `${kind} 方案的任务 CSV 与任务差异只能二选一。`)
    }
    if (!baseline) fail('NOT_FOUND', 404, '找不到变更申请的基线计划。')
    const { tasksCsv, ...rest } = scheme
    result[kind] = { ...rest, taskDiffs: diffsFromTasksCsv(baseline, tasksCsv) }
  }
  return result
}

function applyDiffs(baseline: PlanDraft, input: Pick<ScenarioInput, 'taskDiffs'>): PlanDraft {
  const tasks = new Map(baseline.tasks.map((task) => [task.id, { ...task }]))
  for (const diff of input.taskDiffs) {
    if (diff.operation === 'remove') {
      if (!tasks.has(diff.taskId)) fail('VALIDATION_ERROR', 400, `任务 ${diff.taskId} 不存在，不能删除。`)
      tasks.delete(diff.taskId)
      continue
    }
    const existing = tasks.get(diff.taskId)
    if (diff.operation === 'modify' && !existing) fail('VALIDATION_ERROR', 400, `任务 ${diff.taskId} 不存在，不能修改。`)
    if (diff.operation === 'add' && existing) fail('VALIDATION_ERROR', 400, `任务 ${diff.taskId} 已存在，不能新增。`)
    if (diff.operation !== 'add' && diff.operation !== 'modify') {
      fail('VALIDATION_ERROR', 400, `任务 ${diff.taskId} 的变更类型无效。`)
    }
    if (diff.operation === 'add' && (diff.effortHours === undefined || diff.hourlyRate === undefined)) {
      fail('VALIDATION_ERROR', 400, `新增任务 ${diff.taskId} 必须提供工时和费率。`)
    }
    const base: PlanTask = existing ?? {
      id: diff.taskId,
      title: diff.title ?? diff.taskId,
      requirementIds: [],
      predecessorIds: [],
      modulePaths: [],
      effortHours: diff.effortHours!,
      durationDays: diff.durationDays ?? diff.effortHours! / 8,
      hourlyRate: diff.hourlyRate!,
      earliestStart: 0,
      earliestFinish: 0,
    }
    tasks.set(diff.taskId, {
      ...base,
      title: diff.title ?? base.title,
      requirementIds: diff.requirementIds ?? base.requirementIds,
      predecessorIds: diff.predecessorIds ?? base.predecessorIds,
      modulePaths: diff.modulePaths ?? base.modulePaths,
      effortHours: diff.effortHours ?? base.effortHours,
      durationDays: diff.durationDays ?? base.durationDays,
      hourlyRate: diff.hourlyRate ?? base.hourlyRate,
    })
  }
  try {
    return recomputePlan({ ...baseline, tasks: [...tasks.values()] })
  } catch (error) {
    fail('VALIDATION_ERROR', 400, (error as Error).message)
  }
}

export class DeterministicScenarioAdapter implements ScenarioAdapter {
  compute(context: ScenarioContext, input: ScenarioInputSet): ScenarioDraft {
    const baseline = planFromContext(context)
    const kinds = ['accept', 'reduce', 'defer'] as const
    const ruleVersion = input.accept.estimationInput.ruleVersion
    for (const kind of kinds) {
      const scheme = input[kind]
      if (!scheme.estimationInput.source || !scheme.estimationInput.ruleVersion || !scheme.estimationInput.basis) {
        fail('VALIDATION_ERROR', 400, '三个方案的估算输入都必须包含来源、计算规则版本和依据。')
      }
      if (scheme.estimationInput.ruleVersion !== ruleVersion) {
        fail('VALIDATION_ERROR', 400, '三个方案必须使用相同的计算规则版本。')
      }
    }
    for (const kind of kinds) {
      if (!Array.isArray(input[kind].taskDiffs)) fail('VALIDATION_ERROR', 400, `${kind} 方案的任务差异必须是数组。`)
    }
    // 延期方案：当前交付保持基线；未来要做的工作按延期方案自己的任务差异估算，
    // 未填写时沿用接受方案的差异，得到“推迟的这部分工作”的暂估，而不是整份基线。
    const deferredWork = input.defer.taskDiffs.length ? input.defer : input.accept
    const deferredPlan = applyDiffs(baseline, deferredWork)
    const futureEstimate: FutureEstimate = {
      effortHours: Math.max(0, round(deferredPlan.metrics.effortHours - baseline.metrics.effortHours)),
      cost: Math.max(0, round(deferredPlan.metrics.cost - baseline.metrics.cost)),
      durationDays: Math.max(0, round(deferredPlan.metrics.durationDays - baseline.metrics.durationDays)),
    }
    const scenarios = Object.fromEntries(kinds.map((kind) => {
      const item = input[kind]
      const candidatePlan = kind === 'defer' ? baseline : applyDiffs(baseline, item)
      const assumptions = [item.estimationInput.basis]
      if (kind === 'defer') {
        assumptions.push(input.defer.taskDiffs.length
          ? '当前交付保持基线；未来暂估按延期方案填写的任务差异计算。'
          : '当前交付保持基线；未来暂估沿用接受方案的任务差异计算。')
      }
      const scheme: ScenarioScheme = {
        includedScope: item.includedScope,
        excludedScope: item.excludedScope,
        acceptanceCriteria: item.acceptanceCriteria,
        taskDiffs: item.taskDiffs,
        estimationInput: item.estimationInput,
        candidatePlan,
        metrics: candidatePlan.metrics,
        deltas: {
          effortHours: round(candidatePlan.metrics.effortHours - baseline.metrics.effortHours),
          durationDays: round(candidatePlan.metrics.durationDays - baseline.metrics.durationDays),
          cost: round(candidatePlan.metrics.cost - baseline.metrics.cost),
        },
        assumptions,
        risks: [
          ...(item.excludedScope.length ? [`排除范围：${item.excludedScope.join('、')}`] : []),
          ...(kind === 'defer' ? ['延期事项须正式排期后才能进入实施流程。'] : []),
        ],
        futureEstimate: kind === 'defer' ? futureEstimate : null,
      }
      return [kind, scheme]
    }))
    return {
      analysisRevisionId: context.analysis.id,
      baselinePlanVersion: context.changeRequest.basePlanVersion,
      baselineScanId: context.changeRequest.baseScanId,
      calculationRuleVersion: ruleVersion,
      scenarios: scenarios as { accept: ScenarioScheme; reduce: ScenarioScheme; defer: ScenarioScheme },
    }
  }
}

export function createProductionAdapters(): { analysis: AnalysisAdapter; scenario: ScenarioAdapter } {
  return {
    analysis: new DeterministicAnalysisAdapter(),
    scenario: new DeterministicScenarioAdapter(),
  }
}
