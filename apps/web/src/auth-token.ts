const tokenKey = 'archguard.actor-token'

export function getAuthToken(): string {
  try {
    return sessionStorage.getItem(tokenKey) ?? ''
  } catch {
    return ''
  }
}

export function setAuthToken(token: string): void {
  const value = token.trim()
  if (value) sessionStorage.setItem(tokenKey, value)
  else sessionStorage.removeItem(tokenKey)
}

export function authHeaders(): HeadersInit | undefined {
  const token = getAuthToken()
  return token ? { Authorization: `Bearer ${token}` } : undefined
}
