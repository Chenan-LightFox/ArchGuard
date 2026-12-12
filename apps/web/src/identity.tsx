import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import type { DemoIdentity, SessionActor } from '@archguard/contracts'
import { api } from './api'
import { getActorId, setActorId } from './identity-store'

interface IdentityValue {
  /** 当前操作身份；读取完成前为 undefined。 */
  actor?: SessionActor
  identities: DemoIdentity[]
  switchTo: (id: string) => void
}

const IdentityContext = createContext<IdentityValue | null>(null)

/** 无登录的演示身份：右上角切换“以谁的身份操作”，用于区分申请人和审批人。 */
export function IdentityProvider({ children }: { children: ReactNode }) {
  const [identities, setIdentities] = useState<DemoIdentity[]>([])
  const [actor, setActor] = useState<SessionActor>()
  const [selected, setSelected] = useState(() => getActorId())
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    Promise.all([api.listIdentities(controller.signal), api.getSession(controller.signal)]).then(([list, current]) => {
      if (controller.signal.aborted) return
      setIdentities(list)
      setActor(current)
    }).catch(() => {
      if (controller.signal.aborted) return
      if (getActorId()) {
        // 保存的身份已不存在（例如身份配置变了）：回到默认身份。
        setActorId('')
        setSelected('')
      } else {
        // API 尚未就绪时稍后重试。
        timer = setTimeout(() => setAttempt((value) => value + 1), 3000)
      }
    })
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [selected, attempt])

  const switchTo = useCallback((id: string) => {
    setActorId(id)
    setSelected(id)
  }, [])

  const value = useMemo(() => ({ actor, identities, switchTo }), [actor, identities, switchTo])
  return <IdentityContext.Provider value={value}>{children}</IdentityContext.Provider>
}

export function useIdentity(): IdentityValue {
  const value = useContext(IdentityContext)
  if (!value) throw new Error('useIdentity 必须在 IdentityProvider 内使用。')
  return value
}

export function IdentitySwitcher() {
  const { actor, identities, switchTo } = useIdentity()
  if (!actor || identities.length < 2) return actor ? <span className="status">{actor.name}</span> : null
  return (
    <label className="identity-select">
      <span>当前身份</span>
      <select value={actor.id} onChange={(event) => switchTo(event.target.value)}>
        {identities.map((identity) => <option key={identity.id} value={identity.id}>
          {identity.name}{identity.roles.includes('approver') ? '（审批人）' : '（成员）'}
        </option>)}
      </select>
    </label>
  )
}
