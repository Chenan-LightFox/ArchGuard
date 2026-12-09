import { useState } from 'react'
import type { EditablePlanInput, EditablePlanTask } from '@archguard/contracts'
import { editableNumber, nextId, removeRequirement, removeTask } from './plan-draft'

function ModulePaths({ task, onChange }: { task: EditablePlanTask; onChange: (paths: string[]) => void }) {
  const [text, setText] = useState(task.modulePaths.join('\n'))
  return <textarea id={`${task.id}-paths`} value={text} rows={2} placeholder="src/export/（每行一个路径，可留空）" onChange={(event) => {
    setText(event.target.value)
    onChange(event.target.value.split('\n').map((value) => value.trim()).filter(Boolean))
  }} />
}

export function PlanEditor({ draft, disabled, onChange }: { draft: EditablePlanInput; disabled: boolean; onChange: (draft: EditablePlanInput) => void }) {
  const [rate, setRate] = useState('')
  function updateTask(id: string, changes: Partial<EditablePlanTask>) {
    onChange({ ...draft, tasks: draft.tasks.map((task) => task.id === id ? { ...task, ...changes } : task) })
  }
  function deleteRequirement(id: string) {
    const linked = draft.tasks.some((task) => task.requirementIds.includes(id))
    if (linked && !window.confirm(`删除需求 ${id} 并清除任务中的关联？相关任务将保留。`)) return
    onChange(removeRequirement(draft, id))
  }
  function deleteTask(id: string) {
    const linked = draft.tasks.some((task) => task.predecessorIds.includes(id))
    if (linked && !window.confirm(`删除任务 ${id} 并清除后续任务对它的依赖？请重新核对排程。`)) return
    onChange(removeTask(draft, id))
  }
  return (
    <fieldset disabled={disabled} className="plan-editor">
      <div className="plan-section-heading"><h3>需求拆解 <span className="muted">{draft.requirements.length}</span></h3>
        <button type="button" className="secondary" disabled={draft.requirements.length >= 1000} onClick={() => onChange({ ...draft, requirements: [...draft.requirements, { id: nextId(draft.requirements.map((item) => item.id), 'REQ-'), title: '', description: '' }] })}>添加需求</button>
      </div>
      <div className="plan-requirements">{draft.requirements.map((item) => <div className="plan-requirement" key={item.id}>
        <div className="plan-section-heading"><code>{item.id}</code><button type="button" className="plan-remove" aria-label={`删除需求 ${item.id}`} onClick={() => deleteRequirement(item.id)}>删除</button></div>
        <label htmlFor={`${item.id}-title`}>需求标题</label><input id={`${item.id}-title`} value={item.title} maxLength={500} onChange={(event) => onChange({ ...draft, requirements: draft.requirements.map((req) => req.id === item.id ? { ...req, title: event.target.value } : req) })} />
        <label htmlFor={`${item.id}-description`}>范围与验收要点</label><textarea id={`${item.id}-description`} rows={2} value={item.description} maxLength={20000} onChange={(event) => onChange({ ...draft, requirements: draft.requirements.map((req) => req.id === item.id ? { ...req, description: event.target.value } : req) })} />
      </div>)}</div>
      <div className="plan-section-heading"><h3>任务计划 <span className="muted">{draft.tasks.length}</span></h3>
        <button type="button" className="secondary" disabled={draft.tasks.length >= 1000} onClick={() => onChange({ ...draft, tasks: [...draft.tasks, { id: nextId(draft.tasks.map((item) => item.id), 'T'), title: '', requirementIds: [], predecessorIds: [], modulePaths: [], effortHours: null, durationDays: null, hourlyRate: editableNumber(rate) }] })}>添加任务</button>
      </div>
      <div className="plan-rate">
        <div><label htmlFor="uniform-rate">统一人工费率（元 / 人时）</label><input id="uniform-rate" type="number" min="0" max="1000000" step="any" value={rate} onChange={(event) => setRate(event.target.value)} placeholder="由你填写，0 表示免费" /></div>
        <button type="button" className="secondary" disabled={rate.trim() === '' || !Number.isFinite(Number(rate)) || Number(rate) < 0 || Number(rate) > 1_000_000} onClick={() => {
          if (draft.tasks.some((task) => task.hourlyRate !== null && task.hourlyRate !== Number(rate)) && !window.confirm('将统一费率应用到全部任务？已有单独费率也会被替换。')) return
          onChange({ ...draft, tasks: draft.tasks.map((task) => ({ ...task, hourlyRate: Number(rate) })) })
        }}>应用到全部任务</button>
      </div>
      <p className="muted">工时和持续时长均可修改；时长留空时按 8 人时 / 工作日计算。未填写费率时，人工成本待补充。</p>
      <div className="plan-task-list">{draft.tasks.map((task, index) => <details className="plan-task" key={task.id} open={index === 0 ? true : undefined}>
        <summary><code>{task.id}</code><span>{task.title || '未命名任务'}</span><span className="plan-task-estimate">{task.effortHours === null ? '待估工时' : `${task.effortHours} 人时`}{task.hourlyRate === null ? ' · 待填费率' : ''}</span></summary>
        <div className="plan-task-body">
          <div className="plan-section-heading"><label htmlFor={`${task.id}-title`}>任务标题</label><button type="button" className="plan-remove" aria-label={`删除任务 ${task.id}`} onClick={() => deleteTask(task.id)}>删除任务</button></div>
          <input id={`${task.id}-title`} value={task.title} maxLength={500} onChange={(event) => updateTask(task.id, { title: event.target.value })} />
          <div className="plan-fields">
            <div><label htmlFor={`${task.id}-requirements`}>关联需求（可多选）</label>
              <select id={`${task.id}-requirements`} multiple size={3} value={task.requirementIds} onChange={(event) => updateTask(task.id, { requirementIds: [...event.target.selectedOptions].map((item) => item.value) })}>
                {draft.requirements.map((item) => <option key={item.id} value={item.id}>{item.id} {item.title}</option>)}
              </select>{task.requirementIds.length === 0 && <p className="muted">需求待关联</p>}</div>
            <div><label htmlFor={`${task.id}-predecessors`}>前置任务（可多选）</label>
              <select id={`${task.id}-predecessors`} multiple size={3} value={task.predecessorIds} onChange={(event) => updateTask(task.id, { predecessorIds: [...event.target.selectedOptions].map((item) => item.value) })}>
                {draft.tasks.filter((item) => item.id !== task.id).map((item) => <option key={item.id} value={item.id}>{item.id} {item.title}</option>)}
              </select><p className="muted">无前置任务时可并行；按 Ctrl / ⌘ 可取消或多选。</p></div>
          </div>
          <div className="plan-fields plan-numbers">{([
            ['effortHours', '工时（人时）', '待估算'], ['durationDays', '持续时长（工作日）', '默认：工时 ÷ 8'], ['hourlyRate', '费率（元 / 人时）', '待填写'],
          ] as const).map(([field, label, placeholder]) => <div key={field}><label htmlFor={`${task.id}-${field}`}>{label}</label>
            <input id={`${task.id}-${field}`} type="number" min="0" max="1000000" step="any" value={task[field] ?? ''} placeholder={placeholder} onChange={(event) => updateTask(task.id, { [field]: editableNumber(event.target.value) })} />
          </div>)}</div>
          <label htmlFor={`${task.id}-paths`}>关联代码路径</label><ModulePaths task={task} onChange={(modulePaths) => updateTask(task.id, { modulePaths })} />
          {task.modulePaths.length === 0 && <p className="muted">代码待关联，可稍后补充；会影响变更分析的覆盖范围。</p>}
        </div>
      </details>)}</div>
    </fieldset>
  )
}
