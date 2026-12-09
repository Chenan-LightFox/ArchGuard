import type { PlanDraft, PlanPlanningContext } from '@archguard/contracts'

const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 3 })

export function PlanNotes({ context }: { context?: PlanPlanningContext }) {
  if (!context) return null
  return (
    <div className="plan-notes">
      <p className="muted">来源：{context.source === 'llm' ? 'LLM 辅助起草' : '外部导入'}
        {context.scanId && <> · 扫描提交 <code>{context.scanCommit?.slice(0, 12)}</code></>}
        {context.contextLimited && ' · 仓库背景覆盖有限'}</p>
      {context.originalDescription && <details className="scan-details"><summary>原始需求</summary><p className="preserve-lines">{context.originalDescription}</p></details>}
      {context.assumptions.length > 0 && <details className="scan-details" open><summary>估算假设与关联建议（{context.assumptions.length}）</summary>
        <ul className="plan-note-list">{context.assumptions.map((item, index) => <li key={index}>{item}</li>)}</ul></details>}
      {context.questions.length > 0 && <details className="scan-details" open><summary>待确认问题（{context.questions.length}）</summary>
        <ul className="plan-note-list">{context.questions.map((item, index) => <li key={index}>{item}</li>)}</ul></details>}
    </div>
  )
}

export function PlanSummary({ plan }: { plan: PlanDraft }) {
  return (
    <>
      <div className="metrics">
        <span>工时 <strong>{number.format(plan.metrics.effortHours)} 人时</strong></span>
        <span>交付工期 <strong>{number.format(plan.metrics.durationDays)} 工作日</strong></span>
        <span>人工成本 <strong>{number.format(plan.metrics.cost)} 元</strong></span>
      </div>
      <p className="break-code">一条关键路径 <code>{plan.metrics.criticalPath.join(' → ')}</code></p>
      <p className="muted">按任务依赖排程，未计入人员资源冲突与节假日。</p>
      <div className="scan-table">
        <table className="plan-summary-table">
          <thead><tr><th>任务</th><th>需求</th><th>前置</th><th>工时</th><th>开始 → 完成</th><th>关联代码</th></tr></thead>
          <tbody>{plan.tasks.map((task) => <tr key={task.id}>
            <td><code>{task.id}</code> {task.title}</td><td>{task.requirementIds.join('、') || '待关联'}</td>
            <td>{task.predecessorIds.join('、') || '—'}</td><td>{number.format(task.effortHours)}</td>
            <td>{number.format(task.earliestStart)} → {number.format(task.earliestFinish)}</td><td>{task.modulePaths.join('、') || '待关联'}</td>
          </tr>)}</tbody>
        </table>
      </div>
      <details className="scan-details"><summary>查看需求（{plan.requirements.length}）</summary>
        <ul className="item-list">{plan.requirements.map((item) => <li key={item.id}><strong>{item.id} {item.title}</strong><p className="preserve-lines">{item.description}</p></li>)}</ul>
      </details>
      <PlanNotes context={plan.planningContext} />
    </>
  )
}
