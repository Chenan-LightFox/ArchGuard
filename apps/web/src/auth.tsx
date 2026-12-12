import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { AuthStatus, LoginResult, ProjectRole, SessionActor, SetupAdminInput } from '@archguard/contracts'
import { api } from './api'
import { getAuthToken, setAuthToken, unauthorizedEvent } from './auth-token'

interface AuthValue {
  status?: AuthStatus
  actor?: SessionActor
  /** 正在读取登录状态（首次加载或刷新会话）。 */
  checking: boolean
  /** 无法读取登录状态时的错误，例如 API 离线。 */
  statusError: string
  /** 会话失效后提示用户重新登录。 */
  expired: boolean
  login: (username: string, password: string) => Promise<void>
  setup: (input: SetupAdminInput) => Promise<void>
  loginWithDemoToken: (token: string) => Promise<void>
  logout: () => Promise<void>
  /** 重新读取当前身份，例如创建项目或调整成员后刷新项目角色。 */
  refreshActor: () => Promise<void>
  retry: () => void
}

const AuthContext = createContext<AuthValue | null>(null)

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AuthStatus>()
  const [actor, setActor] = useState<SessionActor>()
  const [checking, setChecking] = useState(true)
  const [statusError, setStatusError] = useState('')
  const [expired, setExpired] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const actorRef = useRef<SessionActor>(undefined)
  actorRef.current = actor

  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    setChecking(true)
    async function load() {
      try {
        const next = await api.authStatus(controller.signal)
        if (controller.signal.aborted) return
        setStatus(next)
        setStatusError('')
        if (getAuthToken()) {
          try {
            const current = await api.getSession(controller.signal)
            if (!controller.signal.aborted) setActor(current)
          } catch {
            if (!controller.signal.aborted) {
              setAuthToken('')
              setActor(undefined)
            }
          }
        }
        if (!controller.signal.aborted) setChecking(false)
      } catch (error) {
        if (controller.signal.aborted) return
        setStatusError(error instanceof Error ? error.message : '无法连接 API。')
        setChecking(false)
        timer = setTimeout(() => setAttempt((value) => value + 1), 5000)
      }
    }
    void load()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [attempt])

  useEffect(() => {
    function onUnauthorized() {
      setAuthToken('')
      if (actorRef.current) setExpired(true)
      setActor(undefined)
    }
    window.addEventListener(unauthorizedEvent, onUnauthorized)
    return () => window.removeEventListener(unauthorizedEvent, onUnauthorized)
  }, [])

  const accept = useCallback((result: LoginResult) => {
    setAuthToken(result.token)
    setActor(result.actor)
    setExpired(false)
    setStatus((current) => current && { ...current, setupRequired: false })
  }, [])

  const login = useCallback(async (username: string, password: string) => {
    accept(await api.login({ username, password }))
  }, [accept])

  const setup = useCallback(async (input: SetupAdminInput) => {
    accept(await api.setupAdmin(input))
  }, [accept])

  const loginWithDemoToken = useCallback(async (token: string) => {
    const value = token.trim()
    if (!value) throw new Error('请输入演示令牌。')
    setAuthToken(value)
    try {
      setActor(await api.getSession(new AbortController().signal))
      setExpired(false)
    } catch (error) {
      setAuthToken('')
      throw error
    }
  }, [])

  const logout = useCallback(async () => {
    try {
      await api.logout()
    } catch {
      // 服务端会话可能已过期；本地仍然清除令牌。
    }
    setAuthToken('')
    setActor(undefined)
    setExpired(false)
  }, [])

  const refreshActor = useCallback(async () => {
    if (!getAuthToken()) return
    try {
      setActor(await api.getSession(new AbortController().signal))
    } catch {
      // 401 已由全局事件处理。
    }
  }, [])

  const value = useMemo<AuthValue>(() => ({
    status, actor, checking, statusError, expired, login, setup, loginWithDemoToken, logout, refreshActor,
    retry: () => setAttempt((current) => current + 1),
  }), [status, actor, checking, statusError, expired, login, setup, loginWithDemoToken, logout, refreshActor])

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth(): AuthValue {
  const value = useContext(AuthContext)
  if (!value) throw new Error('useAuth 必须在 AuthProvider 内使用。')
  return value
}

/** 当前身份在某个项目中的角色。演示令牌按 projects 统一授予 roles。 */
export function rolesFor(actor: SessionActor | undefined, projectId: string): ProjectRole[] {
  if (!actor) return []
  const perProject = actor.projectRoles?.[projectId]
  if (perProject) return perProject
  if (actor.authKind === 'password') return []
  if (actor.projects === 'all' || actor.projects.includes(projectId)) return actor.roles
  return []
}

export function canManageProject(actor: SessionActor | undefined, projectId: string): boolean {
  if (!actor) return false
  if (actor.isAdmin) return true
  const roles = rolesFor(actor, projectId)
  return actor.authKind === 'demo-token' ? roles.length > 0 : roles.includes('owner')
}

export const roleLabels: Record<ProjectRole, string> = {
  member: '成员',
  approver: '审批人',
  owner: '负责人',
}
