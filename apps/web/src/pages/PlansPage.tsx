import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { EditablePlanInput, PlanDraft, PlanInput, PlanVersionSummary, Project, RepositoryScan } from '@archguard/contracts'
import { api } from '../api'
import { PlanEditor } from './PlanEditor'
import { PlanNotes, PlanSummary } from './PlanSummary'
import { createRequestTracker } from './plan-draft'

const example: PlanInput = {
  requirementsMarkdown: '## REQ-07 导出审计记录\n保存导出事件，验证事件字段。',
  tasksCsv: 'id,title,requirementIds,predecessorIds,effortHours,durationDays,hourlyRate,modulePaths\nT1,实现导出日志,REQ-07,,16,,150,src/export/\nT2,回归测试,REQ-07,T1,8,,100,test/',
}
type Operation = 'generate' | 'import' | 'preview' | 'publish' | 'file'

export function PlansPage({ project, onDirtyChange, onOpenLlm }: {
  project: Project
  onDirtyChange: (dirty: boolean) => void
  onOpenLlm: () => void
}) {
  const [mode, setMode] = useState<'generate' | 'import'>('generate')
  const [description, setDescription] = useState('')
  const [scanId, setScanId] = useState('')
  const [scans, setScans] = useState<RepositoryScan[]>([])
  const [configured, setConfigured] = useState<boolean | null>(null)
  const [backgroundError, setBackgroundError] = useState('')
  const [input, setInput] = useState<PlanInput>({ requirementsMarkdown: '', tasksCsv: '' })
  const [draft, setDraft] = useState<EditablePlanInput | null>(null)
  const [draftEpoch, setDraftEpoch] = useState(0)
  const [generateInputDirty, setGenerateInputDirty] = useState(false)
  const [importInputDirty, setImportInputDirty] = useState(false)
  const [draftDirty, setDraftDirty] = useState(false)
  const dirty = generateInputDirty || importInputDirty || draftDirty
  const [preview, setPreview] = useState<PlanDraft | null>(null)
  const [history, setHistory] = useState<PlanVersionSummary[]>([])
  const [version, setVersion] = useState<number | null>(null)
  const [saved, setSaved] = useState<PlanDraft | null>(null)
  const [busy, setBusy] = useState<Operation | null>(null)
  const [error, setError] = useState('')
  const [historyError, setHistoryError] = useState('')
  const [notice, setNotice] = useState('')
  const [feedbackArea, setFeedbackArea] = useState<'input' | 'draft'>('input')
  const requests = useRef(createRequestTracker())
  const editorHeading = useRef<HTMLHeadingElement>(null)
  const errorMessage = useRef<HTMLParagraphElement>(null)

  useEffect(() => { if (error) errorMessage.current?.focus() }, [error])

  useEffect(() => {
    const controller = new AbortController()
    api.listPlans(project.id, controller.signal).then((versions) => {
      if (controller.signal.aborted) return
      setHistory((current) => [...current, ...versions.filter((item) => !current.some((saved) => saved.version === item.version))].sort((a, b) => b.version - a.version))
      setVersion((current) => current ?? versions[0]?.version ?? null)
    }).catch(() => { if (!controller.signal.aborted) setHistoryError('无法读取计划历史。') })
    api.listScans(project.id, controller.signal).then((values) => {
      if (!controller.signal.aborted) setScans(values.filter((scan) => scan.status === 'succeeded'))
    }).catch(() => { if (!controller.signal.aborted) setBackgroundError('暂时无法读取扫描，可不选仓库背景直接起草。') })
    api.llmStatus(controller.signal).then((status) => {
      if (!controller.signal.aborted) setConfigured(status.configured)
    }).catch(() => { /* Generation reports configuration errors without losing input. */ })
    return () => { controller.abort(); requests.current.cancel() }
  }, [project.id])

  useEffect(() => {
    onDirtyChange(dirty)
    const beforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = '' }
    if (dirty) window.addEventListener('beforeunload', beforeUnload)
    return () => window.removeEventListener('beforeunload', beforeUnload)
  }, [dirty, onDirtyChange])
  useEffect(() => () => onDirtyChange(false), [onDirtyChange])

  useEffect(() => {
    if (version === null) return
    const controller = new AbortController()
    api.getPlan(project.id, version, controller.signal).then((plan) => {
      if (!controller.signal.aborted) setSaved(plan)
    }).catch(() => { if (!controller.signal.aborted) setHistoryError('无法读取此计划版本。') })
    return () => controller.abort()
  }, [project.id, version])

  function changed() { setDraftDirty(true); setPreview(null); setNotice(''); setError('') }
  function editDraft(value: EditablePlanInput) { setDraft(value); changed() }
  function mayReplace() { return !draft || !draftDirty || window.confirm('替换当前未发布草稿？已有修改会被新的草稿替换。失败时会保留当前内容。') }
  function acceptDraft(value: EditablePlanInput) {
    setDraft(value); setDraftEpoch((epoch) => epoch + 1); changed()
    setNotice('草稿已就绪，请检查需求、任务依赖与估算后再发布。')
    requestAnimationFrame(() => editorHeading.current?.focus())
  }
  async function run<T>(operation: Operation, execute: (signal: AbortSignal) => Promise<T>, accept: (value: T) => void) {
    if (busy) return
    const token = requests.current.start()
    setFeedbackArea(operation === 'preview' || operation === 'publish' ? 'draft' : 'input')
    setBusy(operation); setError(''); setNotice('')
    try {
      const value = await execute(token.controller.signal)
      if (requests.current.isCurrent(token)) accept(value)
    } catch (failure) {
      if (requests.current.isCurrent(token)) setError(failure instanceof Error ? failure.message : '计划处理失败，请重试。')
    } finally {
      if (requests.current.isCurrent(token)) setBusy(null)
    }
  }

  async function generate(event: FormEvent) {
    event.preventDefault()
    if (!mayReplace()) return
    await run('generate', (signal) => api.generatePlan(project.id, { description, ...(scanId ? { scanId } : {}) }, signal), (value) => {
      setGenerateInputDirty(false)
      acceptDraft(value)
    })
  }
  async function importPlan(event: FormEvent) {
    event.preventDefault()
    if (!mayReplace()) return
    await run('import', (signal) => api.previewPlan(project.id, input, signal), (plan) => {
      setImportInputDirty(false)
      acceptDraft({ requirements: plan.requirements, tasks: plan.tasks, planningContext: { source: 'import', assumptions: [], questions: [] } })
    })
  }
  async function loadFile(file: File | undefined, field: keyof PlanInput) {
    if (!file) return
    await run('file', async () => {
      if (file.size > 1_000_000) throw new Error('文件大小应小于 1 MB。')
      return file.text()
    }, (text) => { setInput((current) => ({ ...current, [field]: text })); setImportInputDirty(true) })
  }
  async function previewOrPublish() {
    if (!draft) return
    if (!preview) {
      await run('preview', (signal) => api.previewStructuredPlan(project.id, draft, signal), setPreview)
    } else {
      await run('publish', (signal) => api.createStructuredPlan(project.id, draft, signal), (plan) => {
        setHistory((versions) => [plan, ...versions.filter((item) => item.version !== plan.version)])
        setVersion(plan.version); setSaved(plan); setDraftDirty(false); setPreview(null)
        setNotice(`已发布计划 v${plan.version}，可在变更分析中使用。`)
      })
    }
  }
  const missingRates = draft?.tasks.filter((task) => task.hourlyRate === null).length ?? 0

  return (
    <div className="stack">
      <section className="card">
        <div className="plan-section-heading"><h2>从需求到实施计划</h2><span className="status">LLM 辅助起草</span></div>
        <p className="muted">描述你想完成的功能与约束，获得一份可以修改的计划，再由你确认发布。</p>
        <div className="plan-entry-switch" role="group" aria-label="计划起草方式">
          <button type="button" className="secondary" aria-pressed={mode === 'generate'} disabled={busy !== null} onClick={() => setMode('generate')}>描述需求</button>
          <button type="button" className="secondary" aria-pressed={mode === 'import'} disabled={busy !== null} onClick={() => setMode('import')}>导入已有计划</button>
        </div>
        {mode === 'generate' ? <form onSubmit={(event) => void generate(event)}>
          <fieldset disabled={busy !== null}>
            {configured === false && <div className="notice"><p>起草计划前，请先配置 LLM 服务。</p><button type="button" className="secondary" onClick={onOpenLlm}>前往 LLM 设置</button></div>}
            <label htmlFor="natural-requirements">你希望实现什么？</label>
            <textarea id="natural-requirements" className="plan-natural-input" rows={6} value={description} maxLength={20000} required placeholder="例如：为系统增加审计日志导出，管理员可以按时间筛选并下载 CSV。需要权限校验和回归测试，尽量复用现有导出模块。" onChange={(event) => { setDescription(event.target.value); setGenerateInputDirty(true) }} />
            <label htmlFor="planning-scan">仓库背景（可选）</label>
            <select id="planning-scan" value={scanId} onChange={(event) => { setScanId(event.target.value); setGenerateInputDirty(true) }}>
              <option value="">不使用扫描，先起草需求与任务</option>
              {scans.map((scan) => <option key={scan.id} value={scan.id}>{scan.ref} · {new Date(scan.createdAt).toLocaleString('zh-CN')}</option>)}
            </select>
            <p className="muted">选择扫描后，会参考文件与依赖摘要建议代码关联。工时为初步估算，人工费率由你填写。</p>
            {backgroundError && <p className="muted">{backgroundError}</p>}
            <button className="primary" disabled={configured === false || !description.trim()}>{busy === 'generate' ? '正在分析需求并起草…' : '分析需求并起草计划'}</button>
          </fieldset>
        </form> : <form onSubmit={(event) => void importPlan(event)}>
          <fieldset disabled={busy !== null}>
            <p className="muted">导入需求 Markdown 和任务 CSV，校验后可在下方继续修改。</p>
            <button type="button" className="secondary" onClick={() => { setInput(example); setImportInputDirty(true) }}>填入格式示例</button>
            <label htmlFor="requirements-file">上传需求 Markdown</label><input id="requirements-file" type="file" accept=".md,.markdown,text/markdown" onChange={(event) => { void loadFile(event.target.files?.[0], 'requirementsMarkdown'); event.target.value = '' }} />
            <label htmlFor="requirements-markdown">需求 Markdown</label><textarea id="requirements-markdown" value={input.requirementsMarkdown} rows={4} maxLength={100000} required onChange={(event) => { setInput({ ...input, requirementsMarkdown: event.target.value }); setImportInputDirty(true) }} />
            <label htmlFor="tasks-file">上传任务 CSV</label><input id="tasks-file" type="file" accept=".csv,text/csv" onChange={(event) => { void loadFile(event.target.files?.[0], 'tasksCsv'); event.target.value = '' }} />
            <label htmlFor="tasks-csv">任务 CSV</label><textarea id="tasks-csv" value={input.tasksCsv} rows={5} maxLength={250000} required onChange={(event) => { setInput({ ...input, tasksCsv: event.target.value }); setImportInputDirty(true) }} />
            <button className="primary">{busy === 'import' ? '正在校验导入…' : '导入并编辑计划'}</button>
          </fieldset>
        </form>}
        {draft && (generateInputDirty || importInputDirty) && <p className="muted plan-feedback">输入区有尚未用于起草或导入的更改，发布下方草稿不会将这些更改纳入计划。</p>}
        {busy === 'generate' && <div className="plan-operation" role="status"><p>正在拆解需求、安排任务和估算工作量，通常需要几十秒。</p><button type="button" className="secondary" onClick={() => { requests.current.cancel(); setBusy(null); setNotice('已取消生成，已有内容已保留。') }}>取消生成</button></div>}
        {error && feedbackArea === 'input' && <p ref={errorMessage} tabIndex={-1} className="error plan-feedback" role="alert">{error}</p>}
        {notice && feedbackArea === 'input' && <p className="plan-feedback" role="status">{notice}</p>}
      </section>
      {draft && <section className="card">
        <div className="plan-section-heading"><h2 ref={editorHeading} tabIndex={-1}>编辑计划草稿</h2><span className={`status ${draftDirty ? 'queued' : 'succeeded'}`}>{draftDirty ? '未发布草稿' : '已发布'}</span></div>
        <p className="muted">{draftDirty ? '逐项核对后发布。草稿尚未自动保存，离开或刷新页面前请确认。' : '这份计划已发布并保存。继续修改后，可以发布为新的基线版本。'}</p>
        <PlanNotes context={draft.planningContext} />
        <PlanEditor key={draftEpoch} draft={draft} disabled={busy !== null} onChange={editDraft} />
        {missingRates > 0 && <p className="muted plan-feedback">人工成本：待补充（{missingRates} 项任务尚未填写费率）</p>}
        {preview && <section className="plan-preview" aria-label="计划计算预览"><h3>校验与计算结果</h3><PlanSummary plan={preview} /></section>}
        {error && feedbackArea === 'draft' && <p ref={errorMessage} tabIndex={-1} className="error plan-feedback" role="alert">{error}</p>}
        {notice && feedbackArea === 'draft' && <p className="plan-feedback" role="status">{notice}</p>}
        <div className="plan-publish"><button type="button" className="primary" disabled={busy !== null || !draftDirty} onClick={() => void previewOrPublish()}>{busy === 'publish' ? '正在发布…' : busy === 'preview' ? '正在校验…' : preview ? '确认发布基线' : '校验并预览计划'}</button>
          <span className="muted">{preview ? '发布时将再次校验并生成新版本。' : '修改内容后，需要重新校验与计算。'}</span></div>
      </section>}
      <section className="card">
        <h2>计划版本</h2>
        {historyError && <p className="error" role="alert">{historyError}</p>}
        {!history.length ? <p className="muted">暂无已发布计划。确认草稿后，你的第一份基线将保存在这里。</p> : <>
          <label htmlFor="plan-version">选择版本</label><select id="plan-version" value={version ?? ''} onChange={(event) => { setSaved(null); setHistoryError(''); setVersion(Number(event.target.value)) }}>
            {history.map((item) => <option key={item.version} value={item.version}>v{item.version}{item.version === history[0].version ? '（当前）' : ''} · {new Date(item.createdAt).toLocaleString('zh-CN')}</option>)}
          </select>
          {saved && <PlanSummary plan={saved} />}
        </>}
      </section>
    </div>
  )
}
