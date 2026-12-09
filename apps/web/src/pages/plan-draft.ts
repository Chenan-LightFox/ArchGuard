import type { EditablePlanInput } from '@archguard/contracts'

export function editableNumber(value: string): number | null {
  return value.trim() === '' ? null : Number(value)
}

export function nextId(ids: readonly string[], prefix: string): string {
  const max = ids.reduce((highest, value) => {
    const suffix = value.startsWith(prefix) ? value.slice(prefix.length) : ''
    return /^\d+$/.test(suffix) && Number.isSafeInteger(Number(suffix)) ? Math.max(highest, Number(suffix)) : highest
  }, 0)
  const next = max + 1
  return prefix + (prefix === 'REQ-' ? String(next).padStart(2, '0') : String(next))
}

export function removeRequirement(draft: EditablePlanInput, id: string): EditablePlanInput {
  return { ...draft, requirements: draft.requirements.filter((item) => item.id !== id), tasks: draft.tasks.map((task) => ({ ...task, requirementIds: task.requirementIds.filter((value) => value !== id) })) }
}

export function removeTask(draft: EditablePlanInput, id: string): EditablePlanInput {
  return { ...draft, tasks: draft.tasks.filter((task) => task.id !== id).map((task) => ({ ...task, predecessorIds: task.predecessorIds.filter((value) => value !== id) })) }
}

export function createRequestTracker() {
  let sequence = 0
  let active: AbortController | undefined
  return {
    start() {
      active?.abort()
      active = new AbortController()
      return { id: ++sequence, controller: active }
    },
    isCurrent(token: { id: number; controller: AbortController }) {
      return token.id === sequence && !token.controller.signal.aborted
    },
    cancel() { sequence++; active?.abort() },
  }
}
