import { useEffect, useRef, useState, type FormEvent } from 'react'
import type {
  AnalysisRevision, ApprovalDecision, ChangeRequest, ChangeSubmission, DeferredItem, PlanDraft, PlanVersionSummary,
  Project, ProjectDeferredItem, RepositoryScan, ScenarioDraft, ScenarioInputSet, ScenarioKind, ScenarioRevision,
  ScenarioTaskDiff,
} from '@archguard/contracts'
import { api } from '../api'
import { createIdempotencyKey } from '../idempotency-key'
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

const verdictLabels = { affected: '受影响', uncertain: '无法判断', unaffected: '不受影响' } as const
const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })
const signed = (value: number) => `${value > 0 ? '+' : ''}${number.format(value)}`

interface SchemeForm {
  includedScope: string
  excludedScope: string
  acceptanceCriteria: string
  mode: 'csv' | 'json'
  tasksCsv: string
  taskDiffs: string
}

const emptyScheme = (): SchemeForm => ({
  includedScope: '',
  excludedScope: '',
  acceptanceCriteria: '',
  mode: 'csv',
  tasksCsv: '',
  taskDiffs: '[]',
})

const csvHeader = 'id,title,requirementIds,predecessorIds,effortHours,durationDays,hourlyRate,modulePaths'

function csvField(value: string | number): string {
  const text = String(value)
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

/** 把基线计划转成与计划导入同格式的任务 CSV，作为各方案编辑的起点。 */
function planToCsv(plan: PlanDraft): string {
  return [csvHeader, ...plan.tasks.map((task) => [
    task.id, task.title, task.requirementIds.join('|'), task.predecessorIds.join('|'), task.effortHours,
    task.durationDays, task.hourlyRate, task.modulePaths.join('|'),
  ].map(csvField).join(','))].join('\n')
}

function localInputValue(iso: string | null): string {
  if (!iso) return ''
  const date = new Date(iso)
  const offset = date.getTimezoneOffset() * 60_000
  return new Date(date.getTime() - offset).toISOString().slice(0, 16)
}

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
  const [changes, setChanges] = useState<ChangeRequest[]>([])
  const [projectDeferred, setProjectDeferred] = useState<ProjectDeferredItem[]>([])
  const [deferredItems, setDeferredItems] = useState<DeferredItem[]>([])
  const [llmConfigured, setLlmConfigured] = useState(false)
  const [preview, setPreview] = useState<ScenarioDraft>()
  const [scheduleDrafts, setScheduleDrafts] = useState<Record<string, { at: string; reason: string }>>({})
  const [plans, setPlans] = useState<PlanVersionSummary[]>([])
  const [scans, setScans] = useState<RepositoryScan[]>([])
  const [selectedId, setSelectedId] = useState('')
  const [detail, setDetail] = useState<ChangeRequest>()
  const [analyses, setAnalyses] = useState<AnalysisRevision[]>([])
  const [scenarioRevisions, setScenarioRevisions] = useState<ScenarioRevision[]>([])
  const [submissions, setSubmissions] = useState<ChangeSubmission[]>([])
  const [decisions, setDecisions] = useState<ApprovalDecision[]>([])
  const [tab, setTab] = useState<'summary' | 'analysis' | 'scenarios' | 'submission' | 'decisions' | 'deferred'>('summary')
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
      api.listProjectDeferredItems(project.id, controller.signal),
      api.llmStatus(controller.signal).catch(() => ({ configured: false })),
    ]).then(([requestList, planList, scanList, deferredList, llm]) => {
      if (controller.signal.aborted) return
      setChanges(requestList)
      setProjectDeferred(deferredList)
      setLlmConfigured(llm.configured)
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
      setDeferredItems([])
      return
    }
    const controller = new AbortController()
    setSchemes(initialSchemes())
    setPreview(undefined)
    setSelectedKind('accept')
    setDecisionComment('')
    setReviewedOpenItems(false)
    Promise.all([
      api.getChangeRequest(project.id, selectedId, controller.signal),
      api.listAnalysisRevisions(project.id, selectedId, controller.signal),
      api.listScenarioRevisions(project.id, selectedId, controller.signal),
      api.listSubmissions(project.id, selectedId, controller.signal),
      api.listDecisions(project.id, selectedId, controller.signal),
      api.listDeferredItems(project.id, selectedId, controller.signal),
    ]).then(([request, analysisList, scenarioList, submissionList, decisionList, deferredList]) => {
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
      setDeferredItems(deferredList)
      setScheduleDrafts(Object.fromEntries(deferredList.map((item) => [item.id, { at: localInputValue(item.scheduledAt), reason: '' }])))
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

  async function createAnalysis(aiReview: boolean) {
    if (!detail) return
    setBusy(aiReview ? 'analysis-ai' : 'analysis')
    setError('')
    setNotice('')
    try {
      await api.createAnalysisRevision(project.id, detail.id, aiReview)
      setRefresh((value) => value + 1)
      setTab('analysis')
      setNotice(aiReview ? '影响分析和 AI 复核已生成，AI 结论已列入待确认事项。' : '影响分析已生成，请复核待确认事项。')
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

  function scenarioInput(): ScenarioInputSet {
    return Object.fromEntries(kinds.map((kind) => {
      const scheme = schemes[kind]
      const useCsv = scheme.mode === 'csv' && scheme.tasksCsv.trim()
      return [kind, {
        kind,
        includedScope: lines(scheme.includedScope),
        excludedScope: lines(scheme.excludedScope),
        acceptanceCriteria: lines(scheme.acceptanceCriteria),
        taskDiffs: scheme.mode === 'json' ? parseDiffs(scheme.taskDiffs, kind) : [],
        ...(useCsv ? { tasksCsv: scheme.tasksCsv } : {}),
        estimationInput: {
          source: estimationSource.trim(),
          ruleVersion: ruleVersion.trim(),
          basis: estimationBasis.trim(),
        },
      }]
    })) as unknown as ScenarioInputSet
  }

  async function fillBaselineCsv(kind?: ScenarioKind) {
    if (!detail) return
    setBusy('baseline')
    setError('')
    try {
      const plan = await api.getPlan(project.id, detail.basePlanVersion, new AbortController().signal)
      const csv = planToCsv(plan)
      setSchemes((current) => Object.fromEntries(kinds.map((item) => [item,
        (kind ? item === kind : item !== 'defer' && !current[item].tasksCsv.trim())
          ? { ...current[item], mode: 'csv', tasksCsv: csv }
          : current[item]])) as Record<ScenarioKind, SchemeForm>)
      setPreview(undefined)
      setNotice(`已填入基线计划 v${detail.basePlanVersion} 的任务，请按方案修改后预览。`)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '无法读取基线计划。')
    } finally {
      setBusy('')
    }
  }

  async function previewScenarios() {
    if (!detail) return
    setBusy('preview')
    setError('')
    setNotice('')
    try {
      setPreview(await api.previewScenarioRevision(project.id, detail.id, scenarioInput()))
    } catch (failure) {
      setPreview(undefined)
      setError(failure instanceof Error ? failure.message : '方案预览失败。')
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
      await api.createScenarioRevision(project.id, detail.id, scenarioInput())
      setPreview(undefined)
      setRefresh((value) => value + 1)
      setNotice('三方案已计算并保存。')
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '方案计算失败。')
    } finally {
      setBusy('')
    }
  }

  async function schedule(item: DeferredItem) {
    if (!detail) return
    const draft = scheduleDrafts[item.id] ?? { at: '', reason: '' }
    if (!draft.at) {
      setError('请选择排期时间。')
      return
    }
    setBusy(`schedule-${item.id}`)
    setError('')
    setNotice('')
    try {
      const updated = await api.scheduleDeferredItem(project.id, detail.id, item.id, {
        scheduledAt: new Date(draft.at).toISOString(),
        ...(draft.reason.trim() ? { reason: draft.reason.trim() } : {}),
      })
      setRefresh((value) => value + 1)
      setNotice(item.schedulingStatus === 'scheduled'
        ? `已改期到 ${new Date(updated.scheduledAt!).toLocaleString('zh-CN')}，原排期已保留在记录中。`
        : `已排期到 ${new Date(updated.scheduledAt!).toLocaleString('zh-CN')}，现在可以在「复扫与报告」记录实施。`)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '排期失败。')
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
    try {
      const key = decisionKeys.current[decision] ?? createIdempotencyKey()
      decisionKeys.current[decision] = key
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
    setPreview(undefined)
  }

  const actor = session.actor
  if (!actor) return null
  const inProject = actor.projects === 'all' || actor.projects.includes(project.id)
  const isApprover = inProject && actor.roles.includes('approver')

  const latestAnalysis = analyses[0]
  const latestScenarios = scenarioRevisions[0]
  const latestSubmission = submissions[0]
  const filteredChanges = statusFilter === 'all' ? changes : changes.filter((item) => item.status === statusFilter)
  const canApprove = detail?.status === 'pending' && latestSubmission &&
    detail.requesterId !== actor.id && isApprover
  const pendingDeferred = projectDeferred.filter((item) => item.schedulingStatus === 'pending')

  return (
    <div className="workspace-grid">
      <section className="card workspace-list">
        <div className="job-heading">
          <h2>变更申请</h2>
          <span className="status">{actor.name} · {isApprover ? '审批人' : '成员'}</span>
        </div>
        {pendingDeferred.length > 0 && <div className="notice">
          <p><strong>待排期事项（{pendingDeferred.length}）</strong></p>
          <ul className="plain-list">{pendingDeferred.map((item) => <li key={item.id}>
            <button className="link-button" onClick={() => { setSelectedId(item.changeRequestId); setTab('deferred'); setNotice('') }}>
              {item.changeRequestTitle}
            </button>
          </li>)}</ul>
        </div>}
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
                ...(deferredItems.length ? [['deferred', '延期排期']] as const : []),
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
                    <button className="secondary" disabled={Boolean(busy)} onClick={() => void createAnalysis(false)}>
                      {busy === 'analysis' ? '分析中…' : latestAnalysis ? '重新生成影响分析' : '生成影响分析'}
                    </button>
                    <button className="secondary" disabled={Boolean(busy) || !llmConfigured}
                      title={llmConfigured ? undefined : '需要管理员先在「LLM 设置」配置 API Key'}
                      onClick={() => void createAnalysis(true)}>
                      {busy === 'analysis-ai' ? 'AI 复核中…' : '生成并 AI 复核'}
                    </button>
                  </div>
                )}
                {detail.status === 'draft' && !llmConfigured && <p className="muted">AI 复核需要先配置 LLM；确定性影响分析不受影响。</p>}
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
                  {latestAnalysis.aiReview && <details className="scan-details" open={!latestAnalysis.confirmedBy}>
                    <summary>AI 复核（{new Date(latestAnalysis.aiReview.reviewedAt).toLocaleString('zh-CN')} · {latestAnalysis.aiReview.reviewedBy}）</summary>
                    <p className="muted">AI 只判断程序算出的影响路径，不能增删任务或生成工时；结论需要人工确认。
                      {!latestAnalysis.aiReview.inventoryComplete && ' 本次项目资料过大，只提交了相关部分，新需求建议未采纳。'}</p>
                    <div className="scan-table"><table>
                      <thead><tr><th>任务</th><th>类型</th><th>AI 判断</th><th>理由</th></tr></thead>
                      <tbody>
                        {latestAnalysis.aiReview.candidates.map((item) => <tr key={`c-${item.taskId}`}>
                          <td><code>{item.taskId}</code></td><td>影响路径</td><td>{verdictLabels[item.verdict]}</td><td>{item.rationale}</td>
                        </tr>)}
                        {latestAnalysis.aiReview.upstreamTasks.map((item) => <tr key={`u-${item.taskId}`}>
                          <td><code>{item.taskId}</code></td><td>前置任务</td><td>{verdictLabels[item.verdict]}</td><td>{item.rationale}</td>
                        </tr>)}
                      </tbody>
                    </table></div>
                    {latestAnalysis.aiReview.newRequirements.length > 0 && <ul>
                      {latestAnalysis.aiReview.newRequirements.map((item) => <li key={item.id}>
                        <strong>{item.id} {item.title}</strong>：{item.description}（{item.rationale}）
                      </li>)}
                    </ul>}
                    {latestAnalysis.aiReview.warnings.map((warning) => <p className="muted" key={warning}>{warning}</p>)}
                  </details>}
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
                  <div className="scan-pagination">
                    <button className="secondary" type="button" disabled={Boolean(busy)} onClick={() => void fillBaselineCsv()}>
                      {busy === 'baseline' ? '读取中…' : '用基线任务填充接受/缩小方案'}
                    </button>
                  </div>
                  <p className="muted">每个方案可以填写完整任务 CSV（与计划导入同一格式，服务端自动换算成相对基线的增删改），或直接填写任务差异 JSON。
                    延期方案的任务表示推迟到以后做的工作，用于估算未来工作量；留空则沿用接受方案的差异。</p>
                  {kinds.map((kind) => <details className="scenario-scheme" key={kind} open={kind === 'accept'}>
                    <summary>{kindLabels[kind]}</summary>
                    <div className="scheme-fields">
                      <label>纳入范围（每行一项）<textarea rows={2} value={schemes[kind].includedScope} onChange={(event) => updateScheme(kind, 'includedScope', event.target.value)} /></label>
                      <label>排除范围（每行一项）<textarea rows={2} value={schemes[kind].excludedScope} onChange={(event) => updateScheme(kind, 'excludedScope', event.target.value)} /></label>
                      <label>验收标准（每行一项）<textarea rows={2} value={schemes[kind].acceptanceCriteria} onChange={(event) => updateScheme(kind, 'acceptanceCriteria', event.target.value)} /></label>
                    </div>
                    <div className="role-checks" role="radiogroup" aria-label={`${kindLabels[kind]}任务输入方式`}>
                      <label className="inline-check"><input type="radio" name={`mode-${kind}`} checked={schemes[kind].mode === 'csv'}
                        onChange={() => updateScheme(kind, 'mode', 'csv')} /> 任务 CSV</label>
                      <label className="inline-check"><input type="radio" name={`mode-${kind}`} checked={schemes[kind].mode === 'json'}
                        onChange={() => updateScheme(kind, 'mode', 'json')} /> 任务差异 JSON</label>
                      {schemes[kind].mode === 'csv' && <button className="link-button" type="button" disabled={Boolean(busy)}
                        onClick={() => void fillBaselineCsv(kind)}>填入基线任务</button>}
                    </div>
                    {schemes[kind].mode === 'csv' ? <label>任务 CSV{kind === 'defer' ? '（推迟的工作，可留空）' : '（留空表示与基线相同）'}
                      <textarea className="code-input" rows={6} value={schemes[kind].tasksCsv} placeholder={csvHeader}
                        onChange={(event) => updateScheme(kind, 'tasksCsv', event.target.value)} />
                    </label> : <>
                      <label>任务差异 JSON
                        <textarea className="code-input" rows={5} value={schemes[kind].taskDiffs} onChange={(event) => updateScheme(kind, 'taskDiffs', event.target.value)} />
                      </label>
                      <p className="muted">支持 add、modify、remove；字段示例：{"[{\"taskId\":\"T1\",\"operation\":\"modify\",\"effortHours\":12}]"}</p>
                    </>}
                  </details>)}
                  <div className="scan-pagination">
                    <button className="secondary" type="button" disabled={Boolean(busy) || !latestAnalysis}
                      onClick={() => void previewScenarios()}>
                      {busy === 'preview' ? '计算中…' : '预览三方案'}
                    </button>
                    <button className="primary" disabled={Boolean(busy) || !latestAnalysis?.confirmedBy}>
                      {busy === 'scenarios' ? '计算中…' : latestScenarios ? '重新计算并保存' : '计算并保存三方案'}
                    </button>
                  </div>
                  {!latestAnalysis?.confirmedBy && <p className="muted">保存方案前需要先确认影响分析；预览不受限制。</p>}
                </form>
                {preview && <div className="stack">
                  <h3>预览（未保存）</h3>
                  <ScenarioTable scenarios={preview.scenarios} />
                </div>}
                {latestScenarios && <div className="stack">
                  <h3>最新方案 v{latestScenarios.revision}</h3>
                  <ScenarioTable scenarios={latestScenarios.scenarios} />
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
                    {detail.requesterId === actor.id && <p className="error">申请人不能审批自己的申请。</p>}
                    {!isApprover && <p className="error">当前身份在本项目没有审批权限。</p>}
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

            {tab === 'deferred' && (
              <div className="stack">
                <p className="muted">延期事项获批后处于“待排期”；正式排期后才能在「复扫与报告」记录实施。改期需要填写原因，所有排期记录只增不改。</p>
                {deferredItems.map((item) => {
                  const draft = scheduleDrafts[item.id] ?? { at: '', reason: '' }
                  const scheduled = item.schedulingStatus === 'scheduled'
                  const changed = draft.at !== localInputValue(item.scheduledAt)
                  return <article className="decision-record" key={item.id}>
                    <strong>{scheduled ? `已排期：${new Date(item.scheduledAt!).toLocaleString('zh-CN')}` : '待排期'}</strong>
                    <p>范围：{item.scope.length ? item.scope.join('、') : '未填写'}</p>
                    {item.futureEstimate && <p className="muted">未来暂估：{number.format(item.futureEstimate.effortHours)} 人时 · {number.format(item.futureEstimate.cost)} 元
                      {item.futureEstimate.durationDays !== null && ` · ${number.format(item.futureEstimate.durationDays)} 工作日`}</p>}
                    {detail.status === 'approved' && <div className="schedule-form">
                      <label>{scheduled ? '改期到' : '排期时间'}
                        <input type="datetime-local" value={draft.at}
                          onChange={(event) => setScheduleDrafts((current) => ({ ...current, [item.id]: { ...draft, at: event.target.value } }))} />
                      </label>
                      {scheduled && <label>改期原因
                        <input maxLength={500} value={draft.reason}
                          onChange={(event) => setScheduleDrafts((current) => ({ ...current, [item.id]: { ...draft, reason: event.target.value } }))} />
                      </label>}
                      <button className="primary" disabled={Boolean(busy) || !draft.at || (scheduled && (!changed || !draft.reason.trim()))}
                        onClick={() => void schedule(item)}>
                        {busy === `schedule-${item.id}` ? '保存中…' : scheduled ? '确认改期' : '确认排期'}
                      </button>
                    </div>}
                    {item.scheduleHistory.length > 0 && <details className="scan-details">
                      <summary>排期记录（{item.scheduleHistory.length}）</summary>
                      <ul>{item.scheduleHistory.map((event) => <li key={event.id}>
                        {new Date(event.createdAt).toLocaleString('zh-CN')} · {event.actorId}：
                        {event.previousScheduledAt ? `${new Date(event.previousScheduledAt).toLocaleString('zh-CN')} → ` : '首次排期 '}
                        {new Date(event.scheduledAt).toLocaleString('zh-CN')}{event.reason ? `（${event.reason}）` : ''}
                      </li>)}</ul>
                    </details>}
                  </article>
                })}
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

function ScenarioTable({ scenarios }: { scenarios: ScenarioDraft['scenarios'] }) {
  return (
    <div className="scan-table"><table>
      <thead><tr><th>方案</th><th>工时</th><th>成本</th><th>工期</th><th>未来暂估</th></tr></thead>
      <tbody>{kinds.map((kind) => {
        const scheme = scenarios[kind]
        return <tr key={kind}>
          <td><strong>{kindLabels[kind]}</strong><br /><span className="muted">{scheme.taskDiffs.length} 项任务差异</span></td>
          <td>{number.format(scheme.metrics.effortHours)} 人时<br /><span className="muted">{signed(scheme.deltas.effortHours)}</span></td>
          <td>{number.format(scheme.metrics.cost)} 元<br /><span className="muted">{signed(scheme.deltas.cost)}</span></td>
          <td>{number.format(scheme.metrics.durationDays)} 工作日<br /><span className="muted">{signed(scheme.deltas.durationDays)}</span></td>
          <td>{scheme.futureEstimate
            ? `${number.format(scheme.futureEstimate.effortHours)} 人时 · ${number.format(scheme.futureEstimate.cost)} 元${scheme.futureEstimate.durationDays !== null ? ` · ${number.format(scheme.futureEstimate.durationDays)} 工作日` : ''}`
            : '—'}</td>
        </tr>
      })}</tbody>
    </table></div>
  )
}
