import assert from 'node:assert/strict'
import { test } from 'node:test'
import { editableNumber, nextId, removeRequirement, removeTask, createRequestTracker } from '../../web/src/pages/plan-draft'
import type { EditablePlanInput } from '@archguard/contracts'

function draft(): EditablePlanInput {
  return {
    requirements: [{ id: 'REQ-01', title: '导出', description: '' }],
    tasks: [
      { id: 'T1', title: '实现', requirementIds: ['REQ-01'], predecessorIds: [], modulePaths: [], effortHours: 8, durationDays: null, hourlyRate: null },
      { id: 'T3', title: '验证', requirementIds: ['REQ-01'], predecessorIds: ['T1'], modulePaths: [], effortHours: 4, durationDays: null, hourlyRate: null },
    ],
  }
}

test('editable numeric fields preserve empty values separately from explicit zero', () => {
  assert.equal(editableNumber(''), null)
  assert.equal(editableNumber('   '), null)
  assert.equal(editableNumber('0'), 0)
  assert.equal(editableNumber('12.5'), 12.5)
})

test('deleting linked items cleans references and new IDs do not rename existing items', () => {
  const value = draft()
  assert.equal(nextId(value.tasks.map((item) => item.id), 'T'), 'T4')
  assert.equal(nextId(value.requirements.map((item) => item.id), 'REQ-'), 'REQ-02')
  assert.deepEqual(removeRequirement(value, 'REQ-01').tasks[0].requirementIds, [])
  const removed = removeTask(value, 'T1')
  assert.deepEqual(removed.tasks.map((item) => item.id), ['T3'])
  assert.deepEqual(removed.tasks[0].predecessorIds, [])
  assert.deepEqual(value.tasks[1].predecessorIds, ['T1'])
})

test('a newer request or cancellation makes earlier async results ineligible to update the draft', () => {
  const tracker = createRequestTracker()
  const first = tracker.start()
  assert.equal(tracker.isCurrent(first), true)
  const second = tracker.start()
  assert.equal(first.controller.signal.aborted, true)
  assert.equal(tracker.isCurrent(first), false)
  assert.equal(tracker.isCurrent(second), true)
  tracker.cancel()
  assert.equal(second.controller.signal.aborted, true)
  assert.equal(tracker.isCurrent(second), false)
})
