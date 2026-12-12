export interface RandomSource {
  getRandomValues<T extends Uint8Array>(array: T): T
  randomUUID?: () => string
}

/**
 * 生成写请求的幂等键（UUID v4 格式）。
 * 浏览器只在安全上下文（HTTPS 或 localhost）提供 crypto.randomUUID；站点经普通 HTTP 访问时它不存在，
 * 这时改用任何页面都可用的 crypto.getRandomValues 组装同样格式的键。
 */
export function createIdempotencyKey(source: RandomSource = globalThis.crypto): string {
  if (typeof source.randomUUID === 'function') return source.randomUUID()
  const bytes = source.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
