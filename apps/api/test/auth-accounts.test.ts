import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { NestFactory } from '@nestjs/core'
import { ActorResolver, bearerToken, canAccessProject, canManageProject, rolesInProject } from '../src/changes/actor'
import { AuthStore, hashToken, sessionPolicyFromEnv } from '../src/auth/auth-store'
import { AuthService } from '../src/auth/auth.service'
import { hashPassword, passwordProblem, verifyPassword } from '../src/auth/passwords'
import { AppModule } from '../src/app.module'
import { SqliteStore } from '../src/storage/sqlite-store'

const setupCode = 'test-setup-code-123456'

function codeOf(error: unknown): string | undefined {
  return (error as { code?: string }).code
}

function freshStore(t: { after: (fn: () => void) => void }): SqliteStore {
  const directory = mkdtempSync(join(tmpdir(), 'archguard-auth-'))
  process.env.ARCHGUARD_DATA_DIR = directory
  const store = new SqliteStore()
  t.after(() => {
    try { store.onModuleDestroy() } catch { /* 已关闭 */ }
    rmSync(directory, { recursive: true, force: true })
  })
  return store
}

test('passwords are salted scrypt hashes and verify in constant format', async () => {
  const first = await hashPassword('correct horse battery')
  const second = await hashPassword('correct horse battery')
  assert.notEqual(first, second)
  assert.match(first, /^scrypt\$\d+\$\d+\$\d+\$/)
  assert.equal(await verifyPassword('correct horse battery', first), true)
  assert.equal(await verifyPassword('wrong password', first), false)
  assert.equal(await verifyPassword('anything', 'not-a-hash'), false)
  assert.ok(passwordProblem('short'))
  assert.equal(passwordProblem('long enough'), null)
})

test('session policy reads bounded hours from the environment', () => {
  assert.deepEqual(sessionPolicyFromEnv({}), { idleHours: 12, absoluteHours: 168 })
  assert.deepEqual(sessionPolicyFromEnv({ ARCHGUARD_SESSION_IDLE_HOURS: '2', ARCHGUARD_SESSION_MAX_HOURS: '24' }), { idleHours: 2, absoluteHours: 24 })
  assert.throws(() => sessionPolicyFromEnv({ ARCHGUARD_SESSION_IDLE_HOURS: '0' }))
})

test('setup, login, throttling, sessions, password change and disabling', async (t) => {
  const store = freshStore(t)
  const accounts = new AuthStore(store)
  const service = new AuthService(accounts, new ActorResolver('[]'), { ARCHGUARD_SETUP_CODE: setupCode })
  assert.equal(service.status().setupRequired, true)

  await assert.rejects(service.setup({ setupCode: 'wrong-code-000000', username: 'admin', password: 'admin-pass-1' }, 'ua'),
    (error) => codeOf(error) === 'FORBIDDEN')
  const admin = await service.setup({ setupCode, username: 'admin', displayName: '管理员', password: 'admin-pass-1' }, 'ua')
  assert.equal(admin.actor.isAdmin, true)
  assert.equal(admin.actor.authKind, 'password')
  assert.equal(service.status().setupRequired, false)
  await assert.rejects(service.setup({ setupCode, username: 'other', password: 'admin-pass-1' }, 'ua'),
    (error) => codeOf(error) === 'STATE_CONFLICT')

  // 令牌只以哈希保存，原文无法从数据库直接读出。
  const stored = store.connection().prepare('SELECT token_hash AS tokenHash FROM user_sessions').all() as { tokenHash: string }[]
  assert.deepEqual(stored.map((row) => row.tokenHash), [hashToken(admin.token)])
  assert.equal(accounts.resolveSessionToken(admin.token)?.isAdmin, true)
  assert.equal(accounts.resolveSessionToken('made-up-token'), undefined)

  const alice = accounts.createUser({ username: 'alice', displayName: 'Alice', passwordHash: await hashPassword('alice-pass-1'), isAdmin: false })
  assert.throws(() => accounts.createUser({ username: 'ALICE', displayName: 'dup', passwordHash: 'x', isAdmin: false }),
    (error) => codeOf(error) === 'STATE_CONFLICT')

  // 用户名不区分大小写；错误 5 次后锁定，正确密码也要等锁定结束。
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await assert.rejects(service.login({ username: 'alice', password: 'wrong-password' }, 'ua'),
      (error) => codeOf(error) === 'NOT_AUTHENTICATED')
  }
  await assert.rejects(service.login({ username: 'Alice', password: 'alice-pass-1' }, 'ua'),
    (error) => codeOf(error) === 'RATE_LIMITED')
  await assert.rejects(service.login({ username: 'nobody', password: 'whatever-1' }, 'ua'),
    (error) => codeOf(error) === 'NOT_AUTHENTICATED')

  const fresh = new AuthService(accounts, new ActorResolver('[]'), {})
  const first = await fresh.login({ username: 'Alice', password: 'alice-pass-1' }, 'browser-a')
  const second = await fresh.login({ username: 'alice', password: 'alice-pass-1' }, 'browser-b')
  assert.equal(first.actor.id, 'alice')
  assert.equal(first.actor.isAdmin, false)
  const firstActor = accounts.resolveSessionToken(first.token)!
  assert.equal(accounts.listSessions(alice.id, firstActor.sessionId).filter((item) => item.current).length, 1)
  assert.equal(accounts.listSessions(alice.id, firstActor.sessionId).length, 2)

  // 改密只保留当前会话。
  await assert.rejects(fresh.changePassword(alice.id, firstActor.sessionId, { currentPassword: 'bad', newPassword: 'alice-pass-2' }),
    (error) => codeOf(error) === 'VALIDATION_ERROR')
  await fresh.changePassword(alice.id, firstActor.sessionId, { currentPassword: 'alice-pass-1', newPassword: 'alice-pass-2' })
  assert.ok(accounts.resolveSessionToken(first.token))
  assert.equal(accounts.resolveSessionToken(second.token), undefined)

  // 注销单个会话后令牌立即失效。
  assert.equal(accounts.revokeSession(alice.id, firstActor.sessionId!), true)
  assert.equal(accounts.resolveSessionToken(first.token), undefined)

  // 停用账号会注销所有会话并禁止登录。
  const third = await fresh.login({ username: 'alice', password: 'alice-pass-2' }, 'browser-c')
  accounts.updateUser(alice.id, { disabled: true })
  assert.equal(accounts.resolveSessionToken(third.token), undefined)
  await assert.rejects(fresh.login({ username: 'alice', password: 'alice-pass-2' }, 'ua'),
    (error) => codeOf(error) === 'NOT_AUTHENTICATED')

  // 至少保留一个启用的管理员。
  const adminUser = accounts.findUserByUsername('admin')!
  assert.throws(() => accounts.updateUser(adminUser.id, { isAdmin: false }), (error) => codeOf(error) === 'STATE_CONFLICT')
  assert.throws(() => accounts.updateUser(adminUser.id, { disabled: true }), (error) => codeOf(error) === 'STATE_CONFLICT')
})

test('expired sessions stop resolving', async (t) => {
  const store = freshStore(t)
  const accounts = new AuthStore(store, { idleHours: 1, absoluteHours: 2 })
  const user = accounts.createUser({ username: 'carol', displayName: 'Carol', passwordHash: await hashPassword('carol-pass-1'), isAdmin: false })
  const session = accounts.createSession(user.id, 'ua')
  assert.ok(accounts.resolveSessionToken(session.token))
  const past = new Date(Date.now() - 1000).toISOString()
  store.connection().prepare('UPDATE user_sessions SET expires_at = ? WHERE id = ?').run(past, session.sessionId)
  assert.equal(accounts.resolveSessionToken(session.token), undefined)
  const other = accounts.createSession(user.id, 'ua')
  store.connection().prepare('UPDATE user_sessions SET absolute_expires_at = ? WHERE id = ?').run(past, other.sessionId)
  assert.equal(accounts.resolveSessionToken(other.token), undefined)
})

test('project roles are per project and the last owner is protected', async (t) => {
  const store = freshStore(t)
  const accounts = new AuthStore(store)
  const one = store.createProject({ name: '项目一', repositoryUrl: 'https://github.com/example/one.git' })
  const two = store.createProject({ name: '项目二', repositoryUrl: 'https://github.com/example/two.git' })
  const dave = accounts.createUser({ username: 'dave', displayName: 'Dave', passwordHash: await hashPassword('dave-pass-1'), isAdmin: false })
  accounts.createUser({ username: 'erin', displayName: 'Erin', passwordHash: await hashPassword('erin-pass-1'), isAdmin: false })

  accounts.setMember(one.id, 'dave', ['member', 'approver', 'owner'], 'admin')
  accounts.setMember(two.id, 'dave', ['member'], 'admin')
  const actor = accounts.actorForUser(accounts.getUser(dave.id)!)
  assert.deepEqual([...rolesInProject(actor, one.id)].sort(), ['approver', 'member', 'owner'])
  assert.deepEqual([...rolesInProject(actor, two.id)], ['member'])
  assert.equal(canAccessProject(actor, two.id), true)
  assert.equal(canManageProject(actor, one.id), true)
  assert.equal(canManageProject(actor, two.id), false)

  assert.throws(() => accounts.setMember(one.id, 'dave', ['member'], 'dave'), (error) => codeOf(error) === 'STATE_CONFLICT')
  assert.throws(() => accounts.removeMember(one.id, 'dave'), (error) => codeOf(error) === 'STATE_CONFLICT')
  accounts.setMember(one.id, 'erin', ['member', 'owner'], 'dave')
  accounts.removeMember(one.id, 'dave')
  assert.deepEqual(accounts.listMembers(one.id).map((member) => member.username), ['erin'])
  // 管理员可以在必要时移除最后一名负责人。
  accounts.removeMember(one.id, 'erin', true)
  assert.equal(accounts.listMembers(one.id).length, 0)
  assert.throws(() => accounts.setMember(one.id, 'ghost', ['member'], 'admin'), (error) => codeOf(error) === 'NOT_FOUND')
})

test('bearer parsing keeps demo tokens working beside accounts', () => {
  assert.equal(bearerToken('Bearer abc'), 'abc')
  assert.equal(bearerToken('bearer   abc'), 'abc')
  assert.equal(bearerToken('Basic abc'), undefined)
  const resolver = new ActorResolver(JSON.stringify([
    { token: 'demo-owner', actorId: 'u-demo', name: '演示', roles: ['member', 'owner'], projects: ['p-1'], admin: true },
  ]))
  const actor = resolver.resolve('Bearer demo-owner')!
  assert.equal(actor.kind, 'demo')
  assert.equal(actor.isAdmin, true)
  assert.equal(resolver.resolve('Bearer unknown'), undefined)
})

interface Response { status: number; body: Record<string, unknown> & unknown[] }

test('HTTP guard: login required, admin-only routes, project membership', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'archguard-auth-http-'))
  process.env.ARCHGUARD_DATA_DIR = directory
  process.env.ARCHGUARD_SETUP_CODE = setupCode
  delete process.env.ARCHGUARD_ACTORS_JSON
  const app = await NestFactory.create(AppModule, { logger: false })
  app.setGlobalPrefix('api')
  try {
    await app.listen(0, '127.0.0.1')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EPERM' || code === 'EACCES') {
      t.skip(`本沙箱禁止监听 127.0.0.1（${code}），跳过 HTTP 鉴权测试。`)
      await app.close()
      rmSync(directory, { recursive: true, force: true })
      return
    }
    throw error
  }
  const base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api`
  async function call(path: string, init: { method?: string; token?: string; body?: unknown; header?: 'bearer' | 'custom' } = {}): Promise<Response> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (init.token) {
      if (init.header === 'bearer') headers.Authorization = `Bearer ${init.token}`
      else headers['X-ArchGuard-Token'] = init.token
    }
    const response = await fetch(base + path, {
      method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    })
    const text = await response.text()
    return { status: response.status, body: text ? JSON.parse(text) : {} }
  }

  try {
    assert.equal((await call('/health')).status, 200)
    assert.equal((await call('/auth/status')).body.setupRequired, true)
    assert.equal((await call('/projects')).status, 401)
    assert.equal((await call('/session')).status, 401)

    const setup = await call('/auth/setup', { body: { setupCode, username: 'admin', password: 'admin-pass-1' } })
    assert.equal(setup.status, 200)
    const adminToken = setup.body.token as string
    assert.equal(((await call('/session', { token: adminToken, header: 'bearer' })).body as { isAdmin: boolean }).isAdmin, true)

    for (const username of ['alice', 'bob']) {
      const created = await call('/users', { token: adminToken, body: { username, password: `${username}-pass-1` } })
      assert.equal(created.status, 201)
    }
    const alice = (await call('/auth/login', { body: { username: 'alice', password: 'alice-pass-1' } })).body.token as string
    const bob = (await call('/auth/login', { body: { username: 'bob', password: 'bob-pass-1' } })).body.token as string
    assert.equal((await call('/auth/login', { body: { username: 'bob', password: 'nope-nope' } })).status, 401)

    // 非管理员不能管理账号或修改 LLM 设置。
    assert.equal((await call('/users', { token: alice })).status, 403)
    assert.equal((await call('/llm/settings', { token: alice, method: 'PUT', body: { apiKey: 'x' } })).status, 403)
    assert.equal((await call('/users/directory', { token: alice })).status, 200)

    // 创建项目的人自动成为负责人；其他人看不到也进不去。
    const own = await call('/projects', { token: alice, body: { name: 'Alice 项目', repositoryUrl: 'https://github.com/example/a.git' } })
    assert.equal(own.status, 201)
    const ownId = own.body.id as string
    const adminProject = await call('/projects', { token: adminToken, body: { name: '管理员项目', repositoryUrl: 'https://github.com/example/b.git' } })
    const adminProjectId = adminProject.body.id as string
    assert.deepEqual(((await call('/projects', { token: alice })).body as { id: string }[]).map((item) => item.id), [ownId])
    assert.equal(((await call('/projects', { token: adminToken })).body as unknown[]).length, 2)
    assert.equal((await call(`/projects/${adminProjectId}/change-requests`, { token: alice })).status, 403)
    assert.equal((await call(`/projects/${ownId}/change-requests`, { token: bob })).status, 403)
    assert.equal((await call(`/projects/${ownId}/deferred-items`, { token: alice })).status, 200)

    const members = await call(`/projects/${ownId}/members`, { token: alice })
    assert.deepEqual((members.body as { username: string; roles: string[] }[]).map((item) => [item.username, item.roles.sort()]),
      [['alice', ['approver', 'member', 'owner']]])
    assert.equal((await call(`/projects/${ownId}/members/bob`, { token: alice, method: 'PUT', body: { roles: ['approver'] } })).status, 200)
    const bobSession = (await call('/session', { token: bob })).body as { projectRoles: Record<string, string[]> }
    assert.deepEqual(bobSession.projectRoles[ownId].sort(), ['approver', 'member'])
    assert.equal((await call(`/projects/${ownId}/change-requests`, { token: bob })).status, 200)
    // 审批人不是负责人，不能改成员或删项目。
    assert.equal((await call(`/projects/${ownId}/members/bob`, { token: bob, method: 'PUT', body: { roles: ['owner'] } })).status, 403)
    assert.equal((await call(`/projects/${ownId}`, { token: bob, method: 'DELETE' })).status, 403)
    assert.equal((await call(`/projects/${ownId}/members/alice`, { token: alice, method: 'DELETE' })).status, 409)

    // 注销后令牌失效；停用账号立即失效。
    assert.equal((await call('/auth/logout', { token: bob, body: {} })).status, 200)
    assert.equal((await call('/session', { token: bob })).status, 401)
    const users = (await call('/users', { token: adminToken })).body as { id: string; username: string }[]
    const aliceId = users.find((user) => user.username === 'alice')!.id
    const adminId = users.find((user) => user.username === 'admin')!.id
    assert.equal((await call(`/users/${adminId}`, { token: adminToken, method: 'PATCH', body: { disabled: true } })).status, 409)
    assert.equal((await call(`/users/${aliceId}`, { token: adminToken, method: 'PATCH', body: { disabled: true } })).status, 200)
    assert.equal((await call('/session', { token: alice })).status, 401)
  } finally {
    await app.close()
    delete process.env.ARCHGUARD_SETUP_CODE
    rmSync(directory, { recursive: true, force: true })
  }
})
