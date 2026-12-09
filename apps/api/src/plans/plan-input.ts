import type { EditablePlanInput, PlanPlanningContext } from '@archguard/contracts'

const idPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label}格式无效。`)
  return value as Record<string, unknown>
}

function text(value: unknown, label: string, max: number, required = false): string {
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) {
    throw new Error(`${label}须为${required ? '非空' : ''}文本，长度不超过 ${max} 字符。`)
  }
  return value.trim()
}

function id(value: unknown, label: string): string {
  if (typeof value !== 'string' || !idPattern.test(value)) throw new Error(`${label}编号无效。`)
  return value
}

function strings(value: unknown, label: string, maxItems = 1000, maxLength = 1024): string[] {
  if (!Array.isArray(value) || value.length > maxItems) throw new Error(`${label}须为最多 ${maxItems} 项的列表。`)
  const result = value.map((item) => text(item, label, maxLength, true))
  if (new Set(result).size !== result.length) throw new Error(`${label}存在重复项。`)
  return result
}

function number(value: unknown, label: string, sixDecimals = false): number | null {
  if (value === null || value === undefined) return null
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1_000_000) {
    throw new Error(`${label}须为 0 到 1,000,000 之间的数字。`)
  }
  if (sixDecimals && Number(value.toFixed(6)) !== value) throw new Error(`${label}最多保留 6 位小数。`)
  return value
}

function context(value: unknown): PlanPlanningContext | undefined {
  if (value === undefined) return undefined
  const item = record(value, '计划说明')
  if (item.source !== 'llm' && item.source !== 'import') throw new Error('计划来源无效。')
  return {
    source: item.source,
    assumptions: strings(item.assumptions, '估算假设', 100, 2000),
    questions: strings(item.questions, '待确认项', 100, 2000),
    ...(item.originalDescription !== undefined ? { originalDescription: text(item.originalDescription, '原始需求', 20_000) } : {}),
    ...(item.scanId !== undefined ? { scanId: id(item.scanId, '扫描') } : {}),
    ...(item.scanCommit !== undefined ? { scanCommit: text(item.scanCommit, '扫描提交', 80, true) } : {}),
    ...(item.contextLimited !== undefined ? { contextLimited: item.contextLimited === true } : {}),
  }
}

/** Validate editable input without turning missing estimates or rates into zero. */
export function parseEditablePlan(value: unknown, allowEmptyTasks = false): EditablePlanInput {
  const input = record(value, '计划')
  if (!Array.isArray(input.requirements) || !input.requirements.length || input.requirements.length > 1000) {
    throw new Error('计划需要包含 1 到 1,000 条需求。')
  }
  if (!Array.isArray(input.tasks) || (!allowEmptyTasks && !input.tasks.length) || input.tasks.length > 1000) {
    throw new Error(`计划需要包含 ${allowEmptyTasks ? '0' : '1'} 到 1,000 条任务。`)
  }
  const requirements = input.requirements.map((value) => {
    const item = record(value, '需求')
    const requirementId = id(item.id, '需求')
    if (!/^REQ-[A-Za-z0-9_-]+$/.test(requirementId)) throw new Error('需求编号须使用 REQ- 前缀，例如 REQ-01。')
    return { id: requirementId, title: text(item.title, '需求标题', 500, true), description: text(item.description, '需求描述', 20_000) }
  })
  const requirementIds = new Set(requirements.map((item) => item.id))
  if (requirementIds.size !== requirements.length) throw new Error('需求编号存在重复。')
  const tasks = input.tasks.map((value) => {
    const item = record(value, '任务')
    const taskId = id(item.id, '任务')
    const requirementIds = strings(item.requirementIds, `任务 ${taskId} 的需求编号`)
    const predecessorIds = strings(item.predecessorIds, `任务 ${taskId} 的前置任务`)
    const modulePaths = strings(item.modulePaths, `任务 ${taskId} 的模块路径`)
    for (const path of modulePaths) {
      if (/[\\:*?\u0000-\u001f]/u.test(path) || path.replace(/\/$/, '').split('/').some((part) => !part || part === '.' || part === '..')) {
        throw new Error(`任务 ${taskId} 的模块路径须为仓库相对路径或目录前缀。`)
      }
    }
    return {
      id: taskId, title: text(item.title, `任务 ${taskId} 的标题`, 500, true),
      requirementIds, predecessorIds, modulePaths,
      effortHours: number(item.effortHours, `任务 ${taskId} 的工时`, true),
      durationDays: number(item.durationDays, `任务 ${taskId} 的持续时长`),
      hourlyRate: number(item.hourlyRate, `任务 ${taskId} 的费率`, true),
    }
  })
  const taskIds = new Set(tasks.map((item) => item.id))
  if (taskIds.size !== tasks.length) throw new Error('任务编号存在重复。')
  for (const task of tasks) {
    for (const requirementId of task.requirementIds) {
      if (!requirementIds.has(requirementId)) throw new Error(`任务 ${task.id} 引用了不存在的需求 ${requirementId}。`)
    }
    for (const predecessorId of task.predecessorIds) {
      if (!taskIds.has(predecessorId)) throw new Error(`任务 ${task.id} 的前置任务 ${predecessorId} 不存在。`)
    }
  }
  const planningContext = context(input.planningContext)
  return { requirements, tasks, ...(planningContext ? { planningContext } : {}) }
}
