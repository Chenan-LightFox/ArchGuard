const actorKey = 'archguard.actor-id'

/** 当前选择的演示身份编号。保存在 localStorage，刷新页面后保持；不是登录凭据。 */
export function getActorId(): string {
  try {
    return localStorage.getItem(actorKey) ?? ''
  } catch {
    return ''
  }
}

export function setActorId(id: string): void {
  try {
    if (id) localStorage.setItem(actorKey, id)
    else localStorage.removeItem(actorKey)
  } catch {
    // 浏览器禁用存储时只在当前页面生效。
  }
}

/** 用自定义请求头选择身份：部署时反向代理会剥离 Authorization。未选择时后端使用默认身份。 */
export function identityHeaders(): Record<string, string> | undefined {
  const id = getActorId()
  return id ? { 'X-ArchGuard-Actor': id } : undefined
}
