import { useEffect, useState, type FormEvent } from 'react'
import type {
  AcceptanceVerdict, ChangeReport, ChangeRequest, ChangeSubmission, ImplementationCheck,
  ImplementationStatus, Project, RepositoryScan,
} from '@archguard/contracts'
import { api } from '../api'
import { useActorSession } from '../useActorSession'

const implementationLabels: Record<ImplementationStatus, string> = {
  not_started: '未开始',
  in_progress: '实施中',
  waiting_scheduling: '等待排期',
  completed: '已完成',
}

const acceptanceLabels: Record<AcceptanceVerdict, string> = {
  accepted: '通过',
  rejected: '拒绝',
  pending: '待确认',
}

export function ReportsPage({ project }: { project: Project }) {
  const session = useActorSession()
  const [tokenDraft, setTokenDraft] = useState(session.token)
  const [changes, setChanges] = useState<ChangeRequest[]>([])
  const [scans, setScans] = useState<RepositoryScan[]>([])
  const [selectedId, setSelectedId] = useState('')
  const [submissions, setSubmissions] = useState<ChangeSubmission[]>([])
  const [checks, setChecks] = useState<ImplementationCheck[]>([])
  const [report, setReport] = useState<ChangeReport>()
  const [checkId, setCheckId] = useState('')
  const [status, setStatus] = useState<ImplementationStatus>('in_progress')
  const [implementationCommit, setImplementationCommit] = useState('')
  const [postScanId, setPostScanId] = useState('')
  const [verdict, setVerdict] = useState<AcceptanceVerdict>('pending')
  const [acceptanceSummary, setAcceptanceSummary] = useState('')
  const [coverageAccepted, setCoverageAccepted] = useState(true)
  const [coverageNote, setCoverageNote] = useState('')
  const [evidenceCommand, setEvidenceCommand] = useState('')
  const [evidencePassed, setEvidencePassed] = useState(true)
  const [evidenceAt, setEvidenceAt] = useState('')
  const [evidenceOutput, setEvidenceOutput] = useState('')
  const [evidenceSource, setEvidenceSource] = useState<'manual' | 'ci'>('manual')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [refresh, setRefresh] = useState(0)

  useEffect(() => {
    if (!session.actor) return
    const controller = new AbortController()
    Promise.all([
      api.listChangeRequests(project.id, controller.signal),
      api.listScans(project.id, controller.signal),
    ]).then(([requestList, scanList]) => {
      if (controller.signal.aborted) return
      const approved = requestList.filter((item) => item.status === 'approved')
      setChanges(approved)
      const completed = scanList.filter((scan) => scan.status === 'succeeded' && scan.summary)
      setScans(completed)
      setPostScanId((current) => current || completed[0]?.id || '')
      setSelectedId((current) => current || approved[0]?.id || '')
    }).catch((failure: unknown) => {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : '无法读取报告数据。')
    })
    return () => controller.abort()
  }, [project.id, session.actor, refresh])

  useEffect(() => {
    if (!session.actor || !selectedId) {
      setSubmissions([])
      setChecks([])
      setReport(undefined)
      return
    }
    const controller = new AbortController()
    setStatus('in_progress')
    setImplementationCommit('')
    setVerdict('pending')
    setAcceptanceSummary('')
    setCoverageAccepted(true)
    setCoverageNote('')
    setEvidenceCommand('')
    setEvidenceOutput('')
    setEvidenceAt('')
    Promise.all([
      api.listSubmissions(project.id, selectedId, controller.signal),
      api.listImplementationChecks(project.id, selectedId, controller.signal),
    ]).then(([submissionList, checkList]) => {
      if (controller.signal.aborted) return
      setSubmissions(submissionList)
      setChecks(checkList)
      const latest = checkList[0]
      setCheckId(latest?.id ?? '')
    }).catch((failure: unknown) => {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : '无法读取实施与报告。')
    })
    return () => controller.abort()
  }, [project.id, selectedId, session.actor, refresh])

  useEffect(() => {
    if (!session.actor || !selectedId) {
      setReport(undefined)
      return
    }
    const check = checks.find((item) => item.id === checkId)
    const submission = check
      ? submissions.find((item) => item.id === check.submissionId)
      : submissions[0]
    if (!submission) {
      setReport(undefined)
      return
    }
    const controller = new AbortController()
    api.getChangeReport(project.id, selectedId, controller.signal, submission.id, check?.id).then((value) => {
      if (!controller.signal.aborted) {
        setReport(value)
        setError('')
      }
    }).catch((failure: unknown) => {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : '无法生成变更报告。')
    })
    return () => controller.abort()
  }, [checks, checkId, project.id, selectedId, session.actor, submissions])

  async function saveCheck(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const submission = submissions[0]
    if (!selectedId || !submission) return
    setBusy('check')
    setError('')
    setNotice('')
    try {
      const hasEvidence = Boolean(evidenceCommand.trim() || evidenceOutput.trim() || evidenceAt)
      if (hasEvidence && (!evidenceCommand.trim() || !evidenceOutput.trim())) {
        throw new Error('填写测试证据时，命令和结果摘要都不能为空。')
      }
      await api.recordImplementationCheck(project.id, selectedId, {
        submissionId: submission.id,
        status,
        ...(implementationCommit.trim() ? { implementationCommit: implementationCommit.trim() } : {}),
        ...(postScanId ? { postScanId } : {}),
        ...(acceptanceSummary.trim() ? {
          requirementAcceptance: { verdict, summary: acceptanceSummary.trim() },
        } : {}),
        coverageReview: {
          accepted: coverageAccepted,
          ...(coverageNote.trim() ? { note: coverageNote.trim() } : {}),
        },
        ...(hasEvidence ? {
          evidence: {
            command: evidenceCommand.trim(),
            passed: evidencePassed,
            ...(evidenceAt ? { executedAt: new Date(evidenceAt).toISOString() } : {}),
            outputSummary: evidenceOutput.trim(),
            source: evidenceSource,
          },
        } : {}),
      })
      setRefresh((value) => value + 1)
      setNotice('实施检查已追加为新版本，历史记录未被覆盖。')
      setEvidenceCommand('')
      setEvidenceOutput('')
      setEvidenceAt('')
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '保存实施检查失败。')
    } finally {
      setBusy('')
    }
  }

  function downloadReport() {
    if (!report) return
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `archguard-report-${report.changeRequest.id}.json`
    link.click()
    URL.revokeObjectURL(url)
  }

  if (!session.actor) {
    return (
      <section className="card">
        <h2>身份验证</h2>
        <p className="muted">实施检查和报告接口需要项目成员令牌。令牌只保存在当前浏览器会话。</p>
        <form onSubmit={(event) => { event.preventDefault(); void session.login(tokenDraft) }}>
          <label htmlFor="report-token">身份令牌</label>
          <input id="report-token" type="password" value={tokenDraft} onChange={(event) => setTokenDraft(event.target.value)} />
          <button className="primary" disabled={session.busy}>{session.busy ? '验证中…' : '进入实施工作区'}</button>
          {session.error && <p className="error" role="alert">{session.error}</p>}
        </form>
      </section>
    )
  }

  const selectedChange = changes.find((item) => item.id === selectedId)
  const latestCheck = checks.find((item) => item.id === checkId) ?? checks[0]
  const comparison = report?.rescan.comparison
  const scenario = report?.submission?.snapshot.scenarioRevision.scenarios[report.submission.selectedKind]

  return (
    <div className="workspace-grid">
      <section className="card workspace-list">
        <div className="job-heading">
          <h2>已通过变更</h2>
          <span className="status">{session.actor.name}</span>
        </div>
        <button className="secondary" onClick={session.logout}>切换身份</button>
        <ul className="item-list approval-list">
          {changes.map((item) => <li className="project-row" key={item.id}>
            <button className="project-item" aria-pressed={item.id === selectedId}
              onClick={() => { setSelectedId(item.id); setNotice(''); setError('') }}>
              <strong>{item.title}</strong>
              <span>计划 v{item.basePlanVersion} · 已通过审批</span>
            </button>
          </li>)}
        </ul>
        {!changes.length && <p className="muted">暂无已通过变更。</p>}
      </section>

      <div className="stack workspace-detail">
        {!selectedChange ? <section className="card"><h2>选择一项已通过的变更</h2>
          <p className="muted">审批通过后，可在这里记录实施证据、复扫并生成报告。</p></section> : <>
          <section className="card">
            <div className="job-heading">
              <div><h2>{selectedChange.title}</h2><p className="muted">{selectedChange.description}</p></div>
              <span className={`status ${latestCheck?.status === 'completed' ? 'succeeded' : 'running'}`}>
                {latestCheck ? implementationLabels[latestCheck.status] : '尚未记录实施'}
              </span>
            </div>
            <ol className="workflow-timeline">
              <li className="complete">已提交</li>
              <li className="complete">已审批</li>
              <li className={latestCheck ? 'complete' : ''}>实施</li>
              <li className={latestCheck?.postScanId ? 'complete' : ''}>复扫</li>
              <li className={latestCheck?.status === 'completed' ? 'complete' : ''}>报告</li>
            </ol>
          </section>

          <section className="card">
            <h2>记录实施检查</h2>
            <p className="muted">每次保存都会追加新版本。完成态必须满足提交、测试、验收和可比复扫条件。</p>
            <form onSubmit={(event) => void saveCheck(event)}>
              <div className="compact-fields">
                <div><label htmlFor="implementation-status">实施状态</label>
                  <select id="implementation-status" value={status} onChange={(event) => setStatus(event.target.value as ImplementationStatus)}>
                    {Object.entries(implementationLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                  </select></div>
                <div><label htmlFor="implementation-commit">实施提交 SHA</label>
                  <input id="implementation-commit" value={implementationCommit} onChange={(event) => setImplementationCommit(event.target.value)} /></div>
              </div>
              <label htmlFor="post-scan">复扫记录</label>
              <select id="post-scan" value={postScanId} onChange={(event) => {
                setPostScanId(event.target.value)
                const scan = scans.find((item) => item.id === event.target.value)
                if (scan?.summary) setImplementationCommit(scan.summary.commit)
              }}>
                <option value="">暂不复扫</option>
                {scans.map((scan) => <option key={scan.id} value={scan.id}>{scan.ref} · {scan.summary?.commit.slice(0, 12)}</option>)}
              </select>
              <div className="compact-fields">
                <div><label htmlFor="acceptance-verdict">需求验收</label>
                  <select id="acceptance-verdict" value={verdict} onChange={(event) => setVerdict(event.target.value as AcceptanceVerdict)}>
                    {Object.entries(acceptanceLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                  </select></div>
                <div><label htmlFor="coverage-accepted">覆盖复核</label>
                  <select id="coverage-accepted" value={coverageAccepted ? 'accepted' : 'rejected'}
                    onChange={(event) => setCoverageAccepted(event.target.value === 'accepted')}>
                    <option value="accepted">已人工复核，可接受</option><option value="rejected">仍有关键缺口</option>
                  </select></div>
              </div>
              <label htmlFor="acceptance-summary">验收结论</label>
              <textarea id="acceptance-summary" rows={2} value={acceptanceSummary} onChange={(event) => setAcceptanceSummary(event.target.value)} />
              <label htmlFor="coverage-note">覆盖复核说明</label>
              <textarea id="coverage-note" rows={2} value={coverageNote} onChange={(event) => setCoverageNote(event.target.value)} />
              <details className="evidence-form">
                <summary>测试证据</summary>
                <label htmlFor="evidence-command">执行命令</label>
                <input id="evidence-command" value={evidenceCommand} onChange={(event) => setEvidenceCommand(event.target.value)} />
                <div className="compact-fields">
                  <div><label htmlFor="evidence-result">执行结果</label>
                    <select id="evidence-result" value={evidencePassed ? 'passed' : 'failed'}
                      onChange={(event) => setEvidencePassed(event.target.value === 'passed')}>
                      <option value="passed">通过</option><option value="failed">失败</option>
                    </select></div>
                  <div><label htmlFor="evidence-source">证据来源</label>
                    <select id="evidence-source" value={evidenceSource} onChange={(event) => setEvidenceSource(event.target.value as 'manual' | 'ci')}>
                      <option value="manual">人工执行</option><option value="ci">CI</option>
                    </select></div>
                </div>
                <label htmlFor="evidence-at">执行时间</label>
                <input id="evidence-at" type="datetime-local" value={evidenceAt} onChange={(event) => setEvidenceAt(event.target.value)} />
                <label htmlFor="evidence-output">结果摘要</label>
                <textarea id="evidence-output" rows={2} value={evidenceOutput} onChange={(event) => setEvidenceOutput(event.target.value)} />
              </details>
              <button className="primary" disabled={busy === 'check' || !submissions.length}>
                {busy === 'check' ? '保存中…' : '追加实施检查'}
              </button>
            </form>
          </section>

          <section className="card">
            <div className="job-heading">
              <h2>实施版本</h2>
              {checks.length > 0 && <select aria-label="选择实施版本" value={checkId} onChange={(event) => setCheckId(event.target.value)}>
                {checks.map((check) => <option key={check.id} value={check.id}>版本 {check.revision} · {implementationLabels[check.status]}</option>)}
              </select>}
            </div>
            {latestCheck ? <div className="stack">
              <div className="metrics">
                <span>实施提交 <strong className="atomic-code">{latestCheck.implementationCommit?.slice(0, 12) ?? '待补充'}</strong></span>
                <span>需求验收 <strong>{latestCheck.requirementAcceptance ? acceptanceLabels[latestCheck.requirementAcceptance.verdict] : '待补充'}</strong></span>
                <span>测试证据 <strong>{latestCheck.evidence.length} 条</strong></span>
              </div>
              {latestCheck.evidence.map((evidence) => <article className="evidence-record" key={evidence.id}>
                <strong>{evidence.passed ? '通过' : '失败'} · <code>{evidence.command}</code></strong>
                <p>{evidence.outputSummary}</p>
                <p className="muted">{evidence.source === 'ci' ? 'CI' : '人工'} · {evidence.recordedBy}</p>
              </article>)}
            </div> : <p className="muted">尚无实施版本。</p>}
          </section>

          <section className="card report-preview">
            <div className="job-heading">
              <h2>变更实施报告</h2>
              <div className="project-actions">
                <button className="secondary" disabled={!report} onClick={downloadReport}>下载 JSON</button>
                <button className="secondary" disabled={!report} onClick={() => window.print()}>打印报告</button>
              </div>
            </div>
            {report ? <div className="stack">
              <div className="report-meta">
                <span>基线计划 <strong>v{report.baseline.planVersion}</strong></span>
                <span>扫描提交 <strong className="atomic-code">{report.baseline.scanCommit?.slice(0, 12) ?? '待确认'}</strong></span>
                <span>审批结果 <strong>{report.decision?.decision === 'approved' ? '已通过' : report.decision?.decision === 'rejected' ? '已拒绝' : '待审批'}</strong></span>
              </div>
              {scenario && <div className="metrics">
                <span>工时 <strong>{scenario.metrics.effortHours} 人时</strong></span>
                <span>成本 <strong>{scenario.metrics.cost} 元</strong></span>
                <span>工期 <strong>{scenario.metrics.durationDays} 工作日</strong></span>
              </div>}
              <h3>复扫比较</h3>
              {comparison ? <>
                <p className={report.rescan.comparable ? 'status succeeded' : 'status failed'}>
                  {report.rescan.comparable ? '扫描可比' : `扫描不可比：${report.rescan.reason ?? '原因未知'}`}
                </p>
                <div className="metrics">
                  <span>新增问题 <strong>{comparison.added.length}</strong></span>
                  <span>仍存在问题 <strong>{comparison.remaining.length}</strong></span>
                  <span>已消失问题 <strong>{comparison.missing.length}</strong></span>
                </div>
                {([
                  ['新增问题', comparison.added],
                  ['仍存在问题', comparison.remaining],
                  ['已消失问题', comparison.missing],
                ] as const).map(([label, issues]) => issues.length > 0 && (
                  <details className="scan-details" key={label}>
                    <summary>{label}（{issues.length}）</summary>
                    <ul className="plan-note-list">{issues.map((issue) => <li key={issue.id}>
                      <code>{issue.path.join(' → ')}</code>
                    </li>)}</ul>
                  </details>
                ))}
              </> : <p className="muted">尚未关联复扫记录。</p>}
              {report.limitations.length > 0 && <div className="notice">
                <h3>报告限制</h3>
                <ul>{report.limitations.map((item) => <li key={item}>{item}</li>)}</ul>
              </div>}
            </div> : <p className="muted">当前变更尚无可读取的提交或报告。</p>}
          </section>
        </>}
        {error && <p className="error workspace-feedback" role="alert">{error}</p>}
        {notice && <p className="workspace-feedback" role="status">{notice}</p>}
      </div>
    </div>
  )
}
