import { useEffect, useState } from 'react'
import type { Project } from '@archguard/contracts'
import { api } from './api'
import { ProjectsPage } from './pages/ProjectsPage'
import { RepositoryScansPage } from './pages/RepositoryScansPage'
import { PlansPage } from './pages/PlansPage'
import { LlmSettingsPage } from './pages/LlmSettingsPage'
import { ChangesPage } from './pages/ChangesPage'
import { ApprovalsPage } from './pages/ApprovalsPage'
import { ReportsPage } from './pages/ReportsPage'
import { LoginPage } from './pages/LoginPage'
import { AccountPage } from './pages/AccountPage'
import { UsersPage } from './pages/UsersPage'
import { useAuth } from './auth'

const sections = {
  projects: { title: '项目工作区', nav: '项目' },
  scans: { title: '架构扫描', nav: '架构扫描' },
  plans: { title: '需求与计划', nav: '需求与计划' },
  changes: { title: '变更分析', nav: '变更分析' },
  approvals: { title: '审批与发布', nav: '审批与发布' },
  reports: { title: '复扫与报告', nav: '复扫与报告' },
  llm: { title: 'LLM 设置', nav: 'LLM 设置' },
  users: { title: '用户管理', nav: '用户管理' },
  account: { title: '账号与会话', nav: '账号与会话' },
} as const

type Section = keyof typeof sections

const connectionStatuses = {
  connecting: { tone: 'running', text: '正在连接 API' },
  ready: { tone: 'succeeded', text: 'API 已连接' },
  offline: { tone: 'failed', text: 'API 离线' },
} as const

export function App() {
  const auth = useAuth()
  if (!auth.actor) return <LoginPage />
  return <Workspace />
}

function Workspace() {
  const auth = useAuth()
  const actor = auth.actor!
  const [section, setSection] = useState<Section>('projects')
  const [planDirty, setPlanDirty] = useState(false)
  const [projects, setProjects] = useState<Project[]>([])
  const [selectedId, setSelectedId] = useState<string>()
  const [ready, setReady] = useState(false)
  const [projectError, setProjectError] = useState('')
  const [retry, setRetry] = useState(0)
  const [health, setHealth] = useState<keyof typeof connectionStatuses>('connecting')
  const [healthError, setHealthError] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    async function checkHealth() {
      try {
        await api.health(controller.signal)
        if (!controller.signal.aborted) {
          setHealth('ready')
          setHealthError('')
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          setHealth('offline')
          setHealthError(error instanceof Error ? error.message : '无法连接 API。')
        }
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void checkHealth(), 5000)
      }
    }
    void checkHealth()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [])

  useEffect(() => {
    if (health !== 'ready') {
      setReady(false)
      setProjectError('')
      return
    }
    setReady(false)
    const controller = new AbortController()
    api.listProjects(controller.signal).then((result) => {
      if (controller.signal.aborted) return
      setProjects(result)
      setReady(true)
      setProjectError('')
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return
      setProjectError(error instanceof Error ? error.message : '无法加载项目列表。')
    })
    return () => controller.abort()
  }, [health, retry, actor.id])

  const active = projects.find((project) => project.id === selectedId) ?? projects[0]
  const current = sections[section]
  const connection = connectionStatuses[health]

  return (
    <div className="layout">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">A</span>
          <strong>ArchGuard</strong>
        </div>
        <nav aria-label="工作台">
          {(Object.keys(sections) as Section[]).filter((key) => key !== 'users' || actor.isAdmin).map((key) => (
            <button key={key} onClick={() => {
              if (key === section) return
              if (section === 'plans' && planDirty && !window.confirm('计划中有未发布的内容，离开后将丢失。确定离开？')) return
              setPlanDirty(false)
              setSection(key)
            }} aria-current={section === key ? 'page' : undefined}>
              {sections[key].nav}
            </button>
          ))}
        </nav>
      </aside>
      <main>
        <div className="topbar">
          <span>本地工作区{active ? ` / ${active.name}` : ''}</span>
          <span className="topbar-actions">
            <span className={`status ${connection.tone}`} role="status">{connection.text}</span>
            <button className="link-button" onClick={() => setSection('account')}>
              {actor.name}{actor.isAdmin ? '（管理员）' : ''}{actor.authKind === 'demo-token' ? '（演示令牌）' : ''}
            </button>
            <button className="secondary" onClick={() => void auth.logout()}>退出</button>
          </span>
        </div>
        <header className="page-header">
          <h1>{current.title}</h1>
        </header>
        {(healthError || projectError) && (
          <div className="notice">
            <p className="error break-code" role="alert">{healthError || projectError}</p>
            {projectError && <button className="secondary" onClick={() => { setProjectError(''); setRetry((value) => value + 1) }}>重试</button>}
          </div>
        )}
        {section === 'projects' ? (
          <ProjectsPage
            projects={projects}
            selectedId={active?.id}
            ready={ready}
            onSelect={setSelectedId}
            onCreate={(project) => {
              setProjects((current) => [project, ...current])
              setSelectedId(project.id)
              void auth.refreshActor()
            }}
            onUpdate={(project) => {
              setProjects((current) => current.map((item) => item.id === project.id ? project : item))
            }}
            onDelete={(id) => {
              setProjects((current) => current.filter((project) => project.id !== id))
              setSelectedId((current) => current === id ? undefined : current)
            }}
          />
        ) : section === 'scans' ? (
          active ? <RepositoryScansPage key={active.id} project={active} /> : (
            <section className="card">
              <h2>先选择一个项目</h2>
              <button className="secondary" onClick={() => setSection('projects')}>返回项目工作区</button>
            </section>
          )
        ) : section === 'plans' ? (
          active ? <PlansPage key={active.id} project={active} onDirtyChange={setPlanDirty} onOpenLlm={() => {
            if (planDirty && !window.confirm('前往 LLM 设置会离开当前页面，未发布内容将丢失。确定继续？')) return
            setPlanDirty(false)
            setSection('llm')
          }} /> : (
            <section className="card">
              <h2>先选择一个项目</h2>
              <button className="secondary" onClick={() => setSection('projects')}>返回项目工作区</button>
            </section>
          )
        ) : section === 'changes' ? (
          active ? <ChangesPage key={active.id} project={active} /> : (
            <section className="card">
              <h2>先选择一个项目</h2>
              <button className="secondary" onClick={() => setSection('projects')}>返回项目工作区</button>
            </section>
          )
        ) : section === 'approvals' ? (
          active ? <ApprovalsPage key={active.id} project={active} /> : (
            <section className="card">
              <h2>先选择一个项目</h2>
              <button className="secondary" onClick={() => setSection('projects')}>返回项目工作区</button>
            </section>
          )
        ) : section === 'reports' ? (
          active ? <ReportsPage key={active.id} project={active} /> : (
            <section className="card">
              <h2>先选择一个项目</h2>
              <button className="secondary" onClick={() => setSection('projects')}>返回项目工作区</button>
            </section>
          )
        ) : section === 'llm' ? <LlmSettingsPage />
          : section === 'users' && actor.isAdmin ? <UsersPage />
          : section === 'account' ? <AccountPage /> : (
          <section className="card">
            <span className="status">待接入</span>
          </section>
        )}
      </main>
    </div>
  )
}
