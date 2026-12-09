import { useCallback, useEffect, useState } from 'react'
import type { SessionActor } from '@archguard/contracts'
import { api } from './api'
import { getAuthToken, setAuthToken } from './auth-token'

export function useActorSession() {
  const [token, setToken] = useState(() => getAuthToken())
  const [actor, setActor] = useState<SessionActor>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!token) {
      setActor(undefined)
      setError('')
      return
    }
    const controller = new AbortController()
    setBusy(true)
    api.getSession(controller.signal).then((value) => {
      if (!controller.signal.aborted) {
        setActor(value)
        setError('')
      }
    }).catch((failure: unknown) => {
      if (!controller.signal.aborted) {
        setActor(undefined)
        setError(failure instanceof Error ? failure.message : '身份令牌无效。')
      }
    }).finally(() => {
      if (!controller.signal.aborted) setBusy(false)
    })
    return () => controller.abort()
  }, [token])

  const login = useCallback(async (value: string) => {
    const next = value.trim()
    setError('')
    if (!next) {
      setError('请输入身份令牌。')
      return
    }
    setAuthToken(next)
    setToken(next)
    if (next === token) {
      setBusy(true)
      try {
        const current = await api.getSession(new AbortController().signal)
        setActor(current)
      } catch (failure) {
        setActor(undefined)
        setError(failure instanceof Error ? failure.message : '身份令牌无效。')
      } finally {
        setBusy(false)
      }
    }
  }, [token])

  const logout = useCallback(() => {
    setAuthToken('')
    setToken('')
    setActor(undefined)
    setError('')
  }, [])

  return { token, actor, error, busy, login, logout }
}
