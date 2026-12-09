import { useEffect, useRef, useState, type FormEvent } from 'react'
import type {
  AnalysisRevision, ApprovalDecision, ChangeRequest, ChangeSubmission, PlanVersionSummary, Project,
  RepositoryScan, ScenarioInputSet, ScenarioKind, ScenarioRevision, ScenarioTaskDiff,
} from '@archguard/contracts'
import { api } from '../api'
import { PlanSummary } from './PlanSummary'
import { useActorSession } from '../useActorSession'

const statusLabels: Record<ChangeRequest['status'], string> = {
  draft: '草稿',
  pending: '待审批',
  approved: '已通过',
  rejected: '已拒绝',
}

const statusTone: Record<ChangeRequest['status'], string> = {
  draft: 'queued',
  pending: 'running',
  approved: 'succeeded',
  rejected: 'failed',
}

const kinds: ScenarioKind[] = ['accept', 'reduce', 'defer']
const kindLabels: Record<ScenarioKind, string> = {
  accept: '接受变更',
  reduce: '缩小范围',
  defer: '延期实施',
}

interface SchemeForm {
  includedScope: string
  excludedScope: string
  acceptanceCriteria: string
  taskDiffs: string
}

const emptyScheme = (): SchemeForm => ({
  includedScope: '',
  excludedScope: '',
  acceptanceCriteria: '',
  taskDiffs: '[]',
})

const initialSchemes = (): Record<ScenarioKind, SchemeForm> => ({
  accept: emptyScheme(),
  reduce: emptyScheme(),
  defer: emptyScheme(),
})

function lines(value: string): string[] {
  return value.split(/\r?\n/).map((item) => item.trim()).filter(Boolean)
}

function parseDiffs(value: string, kind: ScenarioKind): ScenarioTaskDiff[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    throw new Error(`${kindLabels[kind]}的任务差异不是有效 JSON。`)
  }
  if (!Array.isArray(parsed)) throw new Error(`${kindLabels[kind]}的任务差异必须是数组。`)
  return parsed as ScenarioTaskDiff[]
}

export function ApprovalsPage({ project }: { project: Project }) {
  const session = useActorSession()
  const [tokenDraft, setTokenDraft] = useState(session.token)
  const [changes, setChanges] = useState<ChangeRequest[]>([])
  const [plans, setPlans] = useState<PlanVersionSummary[]>([])
  const [scans, setScans] = useState<RepositoryScan[]>([])
  const [selectedId, setSelectedId] = useState('')
  const [detail, setDetail] = useState<ChangeRequest>()
  const [analyses, setAnalyses] = useState<AnalysisRevision[]>([])
  const [scenarioRevisions, setScenarioRevisions] = useState<ScenarioRevision[]>([])
  const [submissions, setSubmissions] = useState<ChangeSubmission[]>([])
  const [decisions, setDecisions] = useState<ApprovalDecision[]>([])
  const [tab, setTab] = useState<'summary' | 'analysis' | 'scenarios' | 'submission' | 'decisions'>('summary')
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [basePlanVersion, setBasePlanVersion] = useState<number | ''>('')
  const [baseScanId, setBaseScanId] = useState('')
  const [editTitle, setEditTitle] = useState('')
  const [editDescription, setEditDescription] = useState('')
  const [editBasePlan, setEditBasePlan] = useState<number | ''>('')
  const [editBaseScan, setEditBaseScan] = useState('')
  const [statusFilter, setStatusFilter] = useState<'all' | ChangeRequest['status']>('all')
  const [selectedKind, setSelectedKind] = useState<ScenarioKind>('accept')
  const [schemes, setSchemes] = useState(initialSchemes)
  const [estimationSource, setEstimationSource] = useState('人工复核')
  const [ruleVersion, setRuleVersion] = useState('v1')
  const [estimationBasis, setEstimationBasis] = useState('基于基线任务和人工调整估算')
  const [reviewedOpenItems, setReviewedOpenItems] = useState(false)
  const [decisionComment, setDecisionComment] = useState('')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [refresh, setRefresh] = useState(0)
  const decisionKeys = useRef<Partial<Record<'approved' | 'rejected', string>>>({})

  useEffect(() => {
    if (!session.actor) return
    const controller = new AbortController()
    Promise.all([
      api.listChangeRequests(project.id, controller.signal),
      api.listPlans(project.id, controller.signal),
      api.listScans(project.id, controller.signal),
    ]).then(([requestList, planList, scanList]) => {
      if (controller.signal.aborted) return
      setChanges(requestList)
      setPlans(planList)
      const completed = scanList.filter((scan) => scan.status === 'succeeded' && scan.summary)
      setScans(completed)
      setBasePlanVersion((current) => current || planList[0]?.version || '')
      setBaseScanId((current) => current || completed[0]?.id || '')
      setSelectedId((current) => current || requestList[0]?.id || '')
    }).catch((failure: unknown) => {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : '无法读取审批数据。')
    })
    return () => controller.abort()
  }, [project.id, session.actor, refresh])

  useEffect(() => {
    if (!session.actor || !selectedId) {
      setDetail(undefined)
      setAnalyses([])
      setScenarioRevisions([])
      setSubmissions([])
      setDecisions([])
      return
    }
    const controller = new AbortController()
    setSchemes(initialSchemes())
    setSelectedKind('accept')
    setDecisionComment('')
    setReviewedOpenItems(false)
    Promise.all([
      api.getChangeRequest(project.id, selectedId, controller.signal),
      api.listAnalysisRevisions(project.id, selectedId, controller.signal),
      api.listScenarioRevisions(project.id, selectedId, controller.signal),
      api.listSubmissions(project.id, selectedId, controller.signal),
      api.listDecisions(project.id, selectedId, controller.signal),
    ]).then(([request, analysisList, scenarioList, submissionList, decisionList]) => {
      if (controller.signal.aborted) return
      setDetail(request)
      setEditTitle(request.title)
      setEditDescription(request.description)
      setEditBasePlan(request.basePlanVersion)
      setEditBaseScan(request.baseScanId)
      setAnalyses(analysisList)
      setScenarioRevisions(scenarioList)
      setSubmissions(submissionList)
      setDecisions(decisionList)
      setReviewedOpenItems(false)
      setError('')
    }).catch((failure: unknown) => {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : '无法读取变更详情。')
    })
    return () => controller.abort()
  }, [project.id, selectedId, session.actor, refresh])

  async function createRequest(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (typeof basePlanVersion !== 'number' || !baseScanId) return
    setBusy('create')
    setError('')
    setNotice('')
    try {
      const created = await api.createChangeRequest(project.id, {
        title, description, basePlanVersion, baseScanId,
      })
      setChanges((current) => [created, ...current])
      setSelectedId(created.id)
      setTitle('')
      setDescription('')
      setNotice('变更申请已创建。')
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '无法创建变更申请。')
    } finally {
      setBusy('')
    }
  }

  async function createAnalysis() {
    if (!detail) return
    setBusy('analysis')
    setError('')
    setNotice('')
    try {
      await api.createAnalysisRevision(project.id, detail.id)
      setRefresh((value) => value + 1)
      setTab('analysis')
      setNotice('影响分析已生成，请复核待确认事项。')
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '影响分析失败。')
    } finally {
      setBusy('')
    }
  }

  async function updateRequest(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!detail || typeof editBasePlan !== 'number' || !editBaseScan) return
    setBusy('update')
    setError('')
    setNotice('')
    try {
      const updated = await api.updateChangeRequest(project.id, detail.id, {
        title: editTitle,
        description: editDescription,
        basePlanVersion: editBasePlan,
        baseScanId: editBaseScan,
        expectedRevision: detail.draftRevision,
      })
      setDetail(updated)
      setChanges((current) => current.map((item) => item.id === updated.id ? updated : item))
      setRefresh((value) => value + 1)
      setNotice('申请内容已更新，旧分析和方案需要重新生成。')
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '无法更新变更申请。')
    } finally {
      setBusy('')
    }
  }

  async function confirmAnalysis() {
    if (!detail || !analyses[0]) return
    setBusy('confirm')
    setError('')
    try {
      await api.confirmAnalysisRevision(project.id, detail.id, analyses[0].id,
        detail.draftRevision, analyses[0].openItems)
      setRefresh((value) => value + 1)
      setNotice('影响分析已确认。')
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '无法确认影响分析。')
    } finally {
      setBusy('')
    }
  }

  async function createScenarios(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!detail) return
    setBusy('scenarios')
    setError('')
    setNotice('')
    try {
      const input = Object.fromEntries(kinds.map((kind) => [kind, {
        kind,
        includedScope: lines(schemes[kind].includedScope),
        excludedScope: lines(schemes[kind].excludedScope),
        acceptanceCriteria: lines(schemes[kind].acceptanceCriteria),
        taskDiffs: parseDiffs(schemes[kind].taskDiffs, kind),
        estimationInput: {
          source: estimationSource.trim(),
          ruleVersion: ruleVersion.trim(),
          basis: estimationBasis.trim(),
        },
      }])) as unknown as ScenarioInputSet
      await api.createScenarioRevision(project.id, detail.id, input)
      setRefresh((value) => value + 1)
      setNotice('三方案已计算并保存。')
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '方案计算失败。')
    } finally {
      setBusy('')
    }
  }

  async function submitForApproval() {
    if (!detail || !scenarioRevisions[0]) return
    setBusy('submit')
    setError('')
    try {
      await api.submitChangeRequest(project.id, detail.id, selectedKind)
      setRefresh((value) => value + 1)
      setTab('submission')
      setNotice('变更已提交审批，业务快照已冻结。')
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '提交审批失败。')
    } finally {
      setBusy('')
    }
  }

  async function decide(decision: 'approved' | 'rejected') {
    if (!detail || !submissions[0] || !session.actor) return
    if (decision === 'rejected' && !decisionComment.trim()) {
      setError('拒绝申请时必须填写原因。')
      return
    }
    setBusy(decision)
    setError('')
    setNotice('')
    const key = decisionKeys.current[decision] ?? crypto.randomUUID()
    decisionKeys.current[decision] = key
    try {
      const result = await api.decideChangeRequest(project.id, detail.id, {
        decision,
        comment: decisionComment.trim(),
        idempotencyKey: key,
        submissionId: submissions[0].id,
        expectedSnapshotHash: submissions[0].snapshotHash,
      })
      delete decisionKeys.current[decision]
      setDecisionComment('')
      setRefresh((value) => value + 1)
      setNotice(decision === 'approved'
        ? result.publishedPlan
          ? `已通过并发布计划 v${result.publishedPlan.version}。`
          : `已通过并登记延期事项 ${result.deferredItem?.id ?? ''}。`
        : '申请已拒绝，历史审批记录已保留。')
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '审批失败。')
    } finally {
      setBusy('')
    }
  }

  function updateScheme(kind: ScenarioKind, field: keyof SchemeForm, value: string) {
    setSchemes((current) => ({ ...current, [kind]: { ...current[kind], [field]: value } }))
  }

  if (!session.actor) {
    return (
      <section className="card">
        <h2>身份验证</h2>
        <p className="muted">审批、提交和报告接口需要项目成员令牌。令牌只保存在当前浏览器会话。</p>
        <form onSubmit={(event) => { event.preventDefault(); void session.login(tokenDraft) }}>
          <label htmlFor="approval-token">身份令牌</label>
          <input id="approval-token" type="password" value={tokenDraft} onChange={(event) => setTokenDraft(event.target.value)} />
          <button className="primary" disabled={session.busy}>{session.busy ? '验证中…' : '进入审批工作区'}</button>
          {session.error && <p className="error" role="alert">{session.error}</p>}
        </form>
      </section>
    )
  }

  const latestAnalysis = analyses[0]
  const latestScenarios = scenarioRevisions[0]
  const latestSubmission = submissions[0]
  const filteredChanges = statusFilter === 'all' ? changes : changes.filter((item) => item.status === statusFilter)
  const canApprove = detail?.status === 'pending' && latestSubmission &&
    detail.requesterId !== session.actor.id && session.actor.roles.includes('approver')

  return (
    <div className="workspace-grid">
      <section className="card workspace-list">
        <div className="job-heading">
          <h2>变更申请</h2>
          <span className="status">{session.actor.name} · {session.actor.roles.includes('approver') ? '审批人' : '成员'}</span>
        </div>
        <button className="secondary" onClick={session.logout}>切换身份</button>
        <label htmlFor="approval-filter">状态筛选</label>
        <select id="approval-filter" value={statusFilter}
          onChange={(event) => setStatusFilter(event.target.value as 'all' | ChangeRequest['status'])}>
          <option value="all">全部（{changes.length}）</option>
          {Object.entries(statusLabels).map(([value, label]) => <option key={value} value={value}>
            {label}（{changes.filter((item) => item.status === value).length}）
          </option>)}
        </select>
        <ul className="item-list approval-list">
          {filteredChanges.map((item) => (
            <li className="project-row" key={item.id}>
              <button className="project-item" aria-pressed={item.id === selectedId}
                onClick={() => { setSelectedId(item.id); setTab('summary'); setNotice('') }}>
                <strong>{item.title}</strong>
                <span>{statusLabels[item.status]} · 计划 v{item.basePlanVersion} · 修订 {item.draftRevision}</span>
              </button>
            </li>
          ))}
        </ul>
        {!filteredChanges.length && <p className="muted">当前筛选下暂无变更申请。</p>}
      </section>

      <div className="stack workspace-detail">
        <section className="card">
          <h2>创建变更申请</h2>
          <form onSubmit={(event) => void createRequest(event)}>
            <label htmlFor="approval-title">标题</label>
            <input id="approval-title" required maxLength={200} value={title} onChange={(event) => setTitle(event.target.value)} />
            <label htmlFor="approval-description">变更描述</label>
            <textarea id="approval-description" rows={4} required maxLength={10_000} value={description}
              onChange={(event) => setDescription(event.target.value)} />
            <div className="compact-fields">
              <div><label htmlFor="approval-plan">基线计划</label><select id="approval-plan" required value={basePlanVersion}
                onChange={(event) => setBasePlanVersion(Number(event.target.value))}>
                {plans.map((plan) => <option key={plan.version} value={plan.version}>v{plan.version}</option>)}
              </select></div>
              <div><label htmlFor="approval-scan">基线扫描</label><select id="approval-scan" required value={baseScanId}
                onChange={(event) => setBaseScanId(event.target.value)}>
                {scans.map((scan) => <option key={scan.id} value={scan.id}>{scan.ref} · {scan.summary?.commit.slice(0, 12)}</option>)}
              </select></div>
            </div>
            <button className="primary" disabled={busy === 'create' || !plans.length || !scans.length}>
              {busy === 'create' ? '创建中…' : '创建申请'}
            </button>
          </form>
        </section>

        {detail && (
          <section className="card">
            <div className="job-heading">
              <div>
                <h2>{detail.title}</h2>
                <p className="muted">申请人 {detail.requesterId} · 修订 {detail.draftRevision}</p>
              </div>
              <span className={`status ${statusTone[detail.status]}`}>{statusLabels[detail.status]}</span>
            </div>
            <div className="workflow-tabs" role="tablist" aria-label="变更详情">
              {([
                ['summary', '摘要'], ['analysis', '影响分析'], ['scenarios', '三方案'],
                ['submission', '提交快照'], ['decisions', '审批记录'],
              ] as const).map(([value, label]) => (
                <button key={value} type="button" role="tab" aria-selected={tab === value}
                  onClick={() => setTab(value)}>{label}</button>
              ))}
            </div>

            {tab === 'summary' && (
              <div className="stack">
                <p className="preserve-lines">{detail.description}</p>
                <div className="metrics">
                  <span>基线计划 <strong>v{detail.basePlanVersion}</strong></span>
                  <span>扫描提交 <strong className="atomic-code">{scans.find((scan) => scan.id === detail.baseScanId)?.summary?.commit.slice(0, 12) ?? detail.baseScanId.slice(0, 8)}</strong></span>
                  <span>待确认事项 <strong>{latestAnalysis?.openItems.length ?? 0}</strong></span>
                </div>
                {detail.status === 'draft' && (
                  <div className="scan-pagination">
                    <button className="secondary" disabled={busy === 'analysis'} onClick={() => void createAnalysis()}>
                      {busy === 'analysis' ? '分析中…' : latestAnalysis ? '重新生成影响分析' : '生成影响分析'}
                    </button>
                  </div>
                )}
                {(detail.status === 'draft' || detail.status === 'rejected') && (
                  <details className="scan-details" open={detail.status === 'rejected'}>
                    <summary>修改申请内容</summary>
                    <form onSubmit={(event) => void updateRequest(event)}>
                      <label htmlFor="edit-title">标题</label>
                      <input id="edit-title" required maxLength={200} value={editTitle} onChange={(event) => setEditTitle(event.target.value)} />
                      <label htmlFor="edit-description">变更描述</label>
                      <textarea id="edit-description" rows={4} maxLength={10_000} value={editDescription}
                        onChange={(event) => setEditDescription(event.target.value)} />
                      <div className="compact-fields">
                        <div><label htmlFor="edit-plan">基线计划</label><select id="edit-plan" value={editBasePlan}
                          onChange={(event) => setEditBasePlan(Number(event.target.value))}>
                          {plans.map((plan) => <option key={plan.version} value={plan.version}>v{plan.version}</option>)}
                        </select></div>
                        <div><label htmlFor="edit-scan">基线扫描</label><select id="edit-scan" value={editBaseScan}
                          onChange={(event) => setEditBaseScan(event.target.value)}>
                          {scans.map((scan) => <option key={scan.id} value={scan.id}>{scan.ref} · {scan.summary?.commit.slice(0, 12)}</option>)}
                        </select></div>
                      </div>
                      <button className="secondary" disabled={busy === 'update'}>
                        {busy === 'update' ? '保存中…' : '保存为新修订'}
                      </button>
                    </form>
                  </details>
                )}
              </div>
            )}

            {tab === 'analysis' && (
              latestAnalysis ? (
                <div className="stack">
                  <p className="muted">修订 {latestAnalysis.revision} · 申请修订 {latestAnalysis.changeRequestRevision}
                    {latestAnalysis.confirmedBy ? ` · 已由 ${latestAnalysis.confirmedBy} 确认` : ' · 待确认'}</p>
                  <div className="scan-table"><table>
                    <thead><tr><th>任务</th><th>分类</th><th>影响路径</th><th>依据</th></tr></thead>
                    <tbody>{latestAnalysis.impactTasks.map((task, index) => <tr key={task.taskId}>
                      <td><code>{task.taskId}</code></td><td>{task.category}</td>
                      <td><code>{latestAnalysis.impactPaths[index]?.join(' → ') ?? '—'}</code></td>
                      <td>{task.reasons.join('；')}</td>
                    </tr>)}</tbody>
                  </table></div>
                  {latestAnalysis.openItems.length > 0 && <div className="notice">
                    <p><strong>待确认事项</strong></p>
                    <ul>{latestAnalysis.openItems.map((item) => <li key={item}>{item}</li>)}</ul>
                    <label><input className="change-confirm" type="checkbox" checked={reviewedOpenItems}
                      onChange={(event) => setReviewedOpenItems(event.target.checked)} /> 我已逐项复核以上影响与覆盖限制</label>
                  </div>}
                  {latestAnalysis.evidenceRefs.length > 0 && <p className="muted">证据引用：{latestAnalysis.evidenceRefs.join('、')}</p>}
                  {!latestAnalysis.confirmedBy && <button className="primary"
                    disabled={busy === 'confirm' || (latestAnalysis.openItems.length > 0 && !reviewedOpenItems)}
                    onClick={() => void confirmAnalysis()}>
                    {busy === 'confirm' ? '确认中…' : '确认影响分析'}
                  </button>}
                </div>
              ) : <p className="muted">尚未生成影响分析。</p>
            )}

            {tab === 'scenarios' && (
              <div className="stack">
                <form className="scenario-form" onSubmit={(event) => void createScenarios(event)}>
                  <div className="compact-fields">
                    <div><label htmlFor="estimation-source">估算来源</label><input id="estimation-source" required value={estimationSource} onChange={(event) => setEstimationSource(event.target.value)} /></div>
                    <div><label htmlFor="estimation-rule">计算规则版本</label><input id="estimation-rule" required value={ruleVersion} onChange={(event) => setRuleVersion(event.target.value)} /></div>
                  </div>
                  <label htmlFor="estimation-basis">估算依据</label>
                  <textarea id="estimation-basis" rows={2} required value={estimationBasis} onChange={(event) => setEstimationBasis(event.target.value)} />
                  {kinds.map((kind) => <details className="scenario-scheme" key={kind} open={kind === 'accept'}>
                    <summary>{kindLabels[kind]}</summary>
                    <div className="scheme-fields">
                      <label>纳入范围（每行一项）<textarea rows={2} value={schemes[kind].includedScope} onChange={(event) => updateScheme(kind, 'includedScope', event.target.value)} /></label>
                      <label>排除范围（每行一项）<textarea rows={2} value={schemes[kind].excludedScope} onChange={(event) => updateScheme(kind, 'excludedScope', event.target.value)} /></label>
                      <label>验收标准（每行一项）<textarea rows={2} value={schemes[kind].acceptanceCriteria} onChange={(event) => updateScheme(kind, 'acceptanceCriteria', event.target.value)} /></label>
                    </div>
                    <label>任务差异 JSON
                      <textarea className="code-input" rows={5} value={schemes[kind].taskDiffs} onChange={(event) => updateScheme(kind, 'taskDiffs', event.target.value)} />
                    </label>
                    <p className="muted">支持 add、modify、remove；字段示例：{"[{\"taskId\":\"T1\",\"operation\":\"modify\",\"effortHours\":12}]"}</p>
                  </details>)}
                  <button className="primary" disabled={busy === 'scenarios' || !latestAnalysis?.confirmedBy}>
                    {busy === 'scenarios' ? '计算中…' : latestScenarios ? '重新计算三方案' : '计算并保存三方案'}
                  </button>
                </form>
                {latestScenarios && <div className="stack">
                  <h3>最新方案 v{latestScenarios.revision}</h3>
                  <div className="scenario-comparison">
                    {kinds.map((kind) => <article key={kind}>
                      <h3>{kindLabels[kind]}</h3>
                      <p>工时 {latestScenarios.scenarios[kind].metrics.effortHours} 人时</p>
                      <p>成本 {latestScenarios.scenarios[kind].metrics.cost} 元</p>
                      <p>工期 {latestScenarios.scenarios[kind].metrics.durationDays} 工作日</p>
                    </article>)}
                  </div>
                </div>}
              </div>
            )}

            {tab === 'submission' && (
              <div className="stack">
                {detail.status === 'draft' && latestScenarios && latestAnalysis?.confirmedBy && (
                  <div className="submission-actions">
                    <label htmlFor="selected-kind">提交方案</label>
                    <select id="selected-kind" value={selectedKind} onChange={(event) => setSelectedKind(event.target.value as ScenarioKind)}>
                      {kinds.map((kind) => <option key={kind} value={kind}>{kindLabels[kind]}</option>)}
                    </select>
                    <button className="primary" disabled={busy === 'submit'} onClick={() => void submitForApproval()}>
                      {busy === 'submit' ? '提交中…' : '提交审批'}
                    </button>
                  </div>
                )}
                {latestSubmission ? <div className="stack">
                  <p>最新提交：<code>{latestSubmission.id}</code></p>
                  <p className="muted">快照 <code>{latestSubmission.snapshotHash}</code></p>
                  <PlanSummary plan={latestSubmission.snapshot.scenarioRevision.scenarios[latestSubmission.selectedKind].candidatePlan} />
                </div> : <p className="muted">尚未提交审批快照。</p>}
              </div>
            )}

            {tab === 'decisions' && (
              <div className="stack">
                {detail.status === 'pending' && latestSubmission && (
                  <div className="decision-panel">
                    <label htmlFor="decision-comment">审批意见</label>
                    <textarea id="decision-comment" rows={3} value={decisionComment}
                      onChange={(event) => setDecisionComment(event.target.value)} />
                    {detail.requesterId === session.actor.id && <p className="error">申请人不能审批自己的申请。</p>}
                    {!session.actor.roles.includes('approver') && <p className="error">当前身份没有审批权限。</p>}
                    <div className="scan-pagination">
                      <button className="primary" disabled={!canApprove || busy === 'approved'} onClick={() => void decide('approved')}>
                        {busy === 'approved' ? '处理中…' : latestSubmission.selectedKind === 'defer' ? '通过并登记延期' : '通过并发布'}
                      </button>
                      <button className="secondary" disabled={!canApprove || busy === 'rejected'} onClick={() => void decide('rejected')}>
                        {busy === 'rejected' ? '处理中…' : '拒绝'}
                      </button>
                    </div>
                  </div>
                )}
                {decisions.map((decision) => <article className="decision-record" key={decision.id}>
                  <strong>{decision.decision === 'approved' ? '通过' : '拒绝'} · {decision.approverId}</strong>
                  <p>{decision.comment || '未填写审批意见'}</p>
                  <time dateTime={decision.createdAt}>{new Date(decision.createdAt).toLocaleString('zh-CN')}</time>
                  <p className="muted">{decision.publishedPlanVersion ? `发布计划 v${decision.publishedPlanVersion}` :
                    decision.deferredItemId ? `延期事项 ${decision.deferredItemId}` : '未发布计划'}</p>
                </article>)}
                {!decisions.length && <p className="muted">暂无审批记录。</p>}
              </div>
            )}

            {error && <p className="error workspace-feedback" role="alert">{error}</p>}
            {notice && <p className="workspace-feedback" role="status">{notice}</p>}
          </section>
        )}
      </div>
    </div>
  )
}
