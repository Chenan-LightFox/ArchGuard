import { randomBytes, timingSafeEqual } from 'node:crypto'
import { Logger } from '@nestjs/common'
import type { AuthStatus, LoginResult, UserAccount } from '@archguard/contracts'
import { toSessionActor, type ActorResolver } from '../changes/actor'
import { fail } from '../changes/errors'
import { AuthStore, USERNAME_PATTERN } from './auth-store'
import { burnPasswordCheck, hashPassword, passwordProblem, verifyPassword } from './passwords'

interface Throttle {
  failures: number
  lockedUntil: number
}

const maxTrackedThrottles = 10_000

function lockMs(failures: number): number {
  if (failures < 5) return 0
  // 第 5 次失败锁 30 秒，此后每次翻倍，最长 15 分钟。
  return Math.min(30_000 * 2 ** (failures - 5), 15 * 60_000)
}

function readSetupCode(env: NodeJS.ProcessEnv): string | undefined {
  const value = env.ARCHGUARD_SETUP_CODE?.trim()
  if (!value) return undefined
  if (value.length < 12 || value.length > 200) throw new Error('ARCHGUARD_SETUP_CODE 至少 12 个字符。')
  return value
}

function sameSecret(left: string, right: string): boolean {
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  return a.length === b.length && timingSafeEqual(a, b)
}

export class AuthService {
  private readonly logger = new Logger('ArchGuardAuth')
  private readonly throttles = new Map<string, Throttle>()
  private setupCode: string | undefined

  constructor(
    private readonly store: AuthStore,
    private readonly actors: ActorResolver,
    env: NodeJS.ProcessEnv = process.env,
  ) {
    if (store.countUsers() === 0) {
      const configured = readSetupCode(env)
      this.setupCode = configured ?? randomBytes(9).toString('base64url')
      this.logger.warn(configured
        ? '尚未创建管理员账号。请在登录页使用 ARCHGUARD_SETUP_CODE 中的初始化码创建第一个管理员。'
        : `尚未创建管理员账号。初始化码：${this.setupCode}（仅本次启动有效，在登录页创建第一个管理员时填写）`)
    }
  }

  status(): AuthStatus {
    return {
      setupRequired: this.store.countUsers() === 0,
      demoTokensEnabled: this.actors.size > 0,
      sessionTtlHours: this.store.sessionPolicy.idleHours,
    }
  }

  private loginResult(user: UserAccount, userAgent: string | undefined): LoginResult {
    const session = this.store.createSession(user.id, userAgent)
    const actor = this.store.actorForUser(user, session.sessionId)
    return { token: session.token, expiresAt: session.expiresAt, actor: toSessionActor(actor) }
  }

  async setup(body: unknown, userAgent: string | undefined): Promise<LoginResult> {
    const input = body as Record<string, unknown> | null
    if (this.store.countUsers() > 0) fail('STATE_CONFLICT', 409, '系统已经初始化，请直接登录。')
    if (!this.setupCode || typeof input?.setupCode !== 'string' || !sameSecret(input.setupCode.trim(), this.setupCode)) {
      fail('FORBIDDEN', 403, '初始化码不正确。请查看 API 启动日志中的初始化码。')
    }
    const { username, displayName, password } = this.parseAccount(input)
    const user = this.store.createFirstAdmin({ username, displayName, passwordHash: await hashPassword(password) })
    this.setupCode = undefined
    this.logger.log(`已创建管理员 ${user.username}。`)
    return this.loginResult(user, userAgent)
  }

  parseAccount(input: Record<string, unknown> | null): { username: string; displayName: string; password: string } {
    const username = typeof input?.username === 'string' ? input.username.trim() : ''
    if (!USERNAME_PATTERN.test(username)) {
      fail('VALIDATION_ERROR', 400, '用户名为 2 到 32 位字母、数字、点、下划线或连字符，且以字母或数字开头。')
    }
    const displayName = typeof input?.displayName === 'string' && input.displayName.trim() ? input.displayName.trim() : username
    const problem = passwordProblem(input?.password)
    if (problem) fail('VALIDATION_ERROR', 400, problem)
    return { username, displayName, password: input!.password as string }
  }

  async login(body: unknown, userAgent: string | undefined): Promise<LoginResult> {
    const input = body as Record<string, unknown> | null
    const username = typeof input?.username === 'string' ? input.username.trim() : ''
    const password = typeof input?.password === 'string' ? input.password : ''
    if (!username || !password || username.length > 64 || password.length > 1024) {
      fail('VALIDATION_ERROR', 400, '请输入用户名和密码。')
    }
    const key = username.toLowerCase()
    const throttle = this.throttles.get(key)
    if (throttle && throttle.lockedUntil > Date.now()) {
      const seconds = Math.ceil((throttle.lockedUntil - Date.now()) / 1000)
      fail('RATE_LIMITED', 429, `登录失败次数过多，请 ${seconds} 秒后再试。`)
    }
    const user = this.store.findUserByUsername(username)
    const valid = user ? await verifyPassword(password, user.passwordHash) : (await burnPasswordCheck(password), false)
    if (!user || !valid || user.disabled) {
      this.recordFailure(key)
      fail('NOT_AUTHENTICATED', 401, '用户名或密码不正确，或账号已停用。')
    }
    this.throttles.delete(key)
    return this.loginResult(user, userAgent)
  }

  private recordFailure(key: string): void {
    if (this.throttles.size >= maxTrackedThrottles) {
      const now = Date.now()
      for (const [name, entry] of this.throttles) if (entry.lockedUntil < now) this.throttles.delete(name)
      if (this.throttles.size >= maxTrackedThrottles) this.throttles.clear()
    }
    const current = this.throttles.get(key) ?? { failures: 0, lockedUntil: 0 }
    const failures = current.failures + 1
    this.throttles.set(key, { failures, lockedUntil: Date.now() + lockMs(failures) })
  }

  async changePassword(userId: string, sessionId: string | undefined, body: unknown): Promise<void> {
    const input = body as Record<string, unknown> | null
    const user = this.store.getUser(userId)
    if (!user) fail('NOT_FOUND', 404, '找不到当前账号。')
    if (typeof input?.currentPassword !== 'string' || !await verifyPassword(input.currentPassword, user.passwordHash)) {
      fail('VALIDATION_ERROR', 400, '当前密码不正确。')
    }
    const problem = passwordProblem(input.newPassword)
    if (problem) fail('VALIDATION_ERROR', 400, problem)
    // 改密后注销其他设备上的会话，只保留当前会话。
    this.store.setPassword(userId, await hashPassword(input.newPassword as string), sessionId)
  }
}
