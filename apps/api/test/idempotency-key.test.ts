import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createIdempotencyKey } from '../../web/src/idempotency-key'

const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

test('idempotency keys use randomUUID when the browser provides it', () => {
  const key = createIdempotencyKey({ randomUUID: () => 'from-random-uuid', getRandomValues: (array) => array })
  assert.equal(key, 'from-random-uuid')
})

test('idempotency keys fall back to getRandomValues on plain HTTP pages', () => {
  // 普通 HTTP 页面：浏览器有 getRandomValues，没有 randomUUID。
  const insecurePage = { getRandomValues: <T extends Uint8Array>(array: T): T => globalThis.crypto.getRandomValues(array) }
  const keys = new Set(Array.from({ length: 50 }, () => createIdempotencyKey(insecurePage)))
  assert.equal(keys.size, 50)
  for (const key of keys) assert.match(key, uuidV4)
})

test('fallback keys carry the UUID v4 version and variant bits', () => {
  const key = createIdempotencyKey({ getRandomValues: (array) => array.fill(0xff) })
  assert.equal(key, 'ffffffff-ffff-4fff-bfff-ffffffffffff')
})
