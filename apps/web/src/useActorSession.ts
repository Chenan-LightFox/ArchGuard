import { useAuth } from './auth'

/** 兼容旧页面的身份入口：身份由全局登录状态提供，页面内不再单独填写令牌。 */
export function useActorSession() {
  const auth = useAuth()
  return { actor: auth.actor, logout: auth.logout }
}
