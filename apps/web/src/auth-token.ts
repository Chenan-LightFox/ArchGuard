const tokenKey = 'archguard.session-token'
const legacyKey = 'archguard.actor-token'

/** 会话令牌只保存在当前浏览器标签页的 sessionStorage，关闭会话即失效。 */
export function getAuthToken(): string {
  try {
    return sessionStorage.getItem(tokenKey) ?? sessionStorage.getItem(legacyKey) ?? ''
  } catch {
    return ''
  }
}

export function setAuthToken(token: string): void {
  const value = token.trim()
  try {
    sessionStorage.removeItem(legacyKey)
    if (value) sessionStorage.setItem(tokenKey, value)
    else sessionStorage.removeItem(tokenKey)
  } catch {
    // 浏览器禁用存储时仅在内存中保持当前页面状态。
  }
}

/**
 * 使用自定义请求头传递令牌：部署时反向代理会剥离 Authorization，
 * 也避免与站点外层的 Basic 认证冲突。后端同时接受 Authorization: Bearer。
 */
export function authHeaders(): Record<string, string> | undefined {
  const token = getAuthToken()
  return token ? { 'X-ArchGuard-Token': token } : undefined
}

/** 任一请求返回 401 时广播，登录状态据此回到登录页。 */
export const unauthorizedEvent = 'archguard:unauthorized'
