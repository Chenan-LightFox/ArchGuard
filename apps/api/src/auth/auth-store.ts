import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ProjectMember, ProjectRole, UserAccount, UserSession } from '@archguard/contracts'
import type { Actor, SessionLookup } from '../changes/actor'
import { fail } from '../changes/errors'
import type { SqliteStore } from '../storage/sqlite-store'

export const USERNAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{1,31}$/
const ROLES: readonly ProjectRole[] = ['member', 'approver', 'owner']

interface UserRow {
  id: string
  username: string
  displayName: string
  passwordHash: string
  isAdmin: number
  disabled: number
  passwordChangedAt: string
  createdAt: string
}

interface SessionRow {
  id: string
  userId: string
  createdAt: string
  lastSeenAt: string
  expiresAt: string
  absoluteExpiresAt: string
  revokedAt: string | null
  userAgent: string | null
}

const userColumns = `
  id, username, display_name AS displayName, password_hash AS passwordHash, is_admin AS isAdmin,
  disabled, password_changed_at AS passwordChangedAt, created_at AS createdAt
`

const sessionColumns = `
  id, user_id AS userId, created_at AS createdAt, last_seen_at AS lastSeenAt, expires_at AS expiresAt,
  absolute_expires_at AS absoluteExpiresAt, revoked_at AS revokedAt, user_agent AS userAgent
`

export interface AuthUser extends UserAccount {
  passwordHash: string
}

function readUser(row: UserRow): AuthUser {
  return { ...row, isAdmin: row.isAdmin === 1, disabled: row.disabled === 1 }
}

function publicUser(user: AuthUser): UserAccount {
  const { passwordHash: _hidden, ...rest } = user
  return rest
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export function normalizeRoles(value: unknown): ProjectRole[] {
  if (!Array.isArray(value) || value.some((role) => !ROLES.includes(role as ProjectRole))) {
    fail('VALIDATION_ERROR', 400, '角色只能是 member、approver、owner。')
  }
  // 每个项目成员都具备 member 角色；审批人与负责人是额外授权。
  const roles = new Set<ProjectRole>(['member', ...(value as ProjectRole[])])
  return ROLES.filter((role) => roles.has(role))
}

export interface SessionPolicy {
  /** 闲置多久后会话失效（小时），每次使用会顺延。 */
  idleHours: number
  /** 无论是否活跃，会话最长有效期（小时）。 */
  absoluteHours: number
}

export function sessionPolicyFromEnv(env: NodeJS.ProcessEnv = process.env): SessionPolicy {
  const idle = Number(env.ARCHGUARD_SESSION_IDLE_HOURS ?? 12)
  const absolute = Number(env.ARCHGUARD_SESSION_MAX_HOURS ?? 24 * 7)
  if (!Number.isFinite(idle) || idle <= 0 || idle > 24 * 30) throw new Error('ARCHGUARD_SESSION_IDLE_HOURS 应为 0 到 720 之间的小时数。')
  if (!Number.isFinite(absolute) || absolute < idle || absolute > 24 * 90) {
    throw new Error('ARCHGUARD_SESSION_MAX_HOURS 应不小于闲置时长且不超过 2160 小时。')
  }
  return { idleHours: idle, absoluteHours: absolute }
}

const hour = 60 * 60 * 1000
const touchIntervalMs = 60 * 1000

/** 账号、会话与项目成员的持久化，和业务数据共用同一个 SQLite 连接。 */
export class AuthStore implements SessionLookup {
  private readonly db: DatabaseSync

  constructor(store: SqliteStore, private readonly policy: SessionPolicy = sessionPolicyFromEnv()) {
    this.db = store.connection()
  }

  get sessionPolicy(): SessionPolicy {
    return this.policy
  }

  countUsers(): number {
    return (this.db.prepare('SELECT COUNT(*) AS count FROM users').get() as { count: number }).count
  }

  countActiveAdmins(): number {
    return (this.db.prepare('SELECT COUNT(*) AS count FROM users WHERE is_admin = 1 AND disabled = 0').get() as { count: number }).count
  }

  findUserByUsername(username: string): AuthUser | undefined {
    const row = this.db.prepare(`SELECT ${userColumns} FROM users WHERE username = ?`).get(username) as UserRow | undefined
    return row ? readUser(row) : undefined
  }

  getUser(id: string): AuthUser | undefined {
    const row = this.db.prepare(`SELECT ${userColumns} FROM users WHERE id = ?`).get(id) as UserRow | undefined
    return row ? readUser(row) : undefined
  }

  listUsers(): UserAccount[] {
    const rows = this.db.prepare(`SELECT ${userColumns} FROM users ORDER BY created_at, username`).all() as unknown as UserRow[]
    return rows.map((row) => publicUser(readUser(row)))
  }

  /** 所有启用账号的用户名与显示名，供项目负责人添加成员时选择。 */
  directory(): { username: string; displayName: string }[] {
    return this.db.prepare(`
      SELECT username, display_name AS displayName FROM users WHERE disabled = 0 ORDER BY username
    `).all() as unknown as { username: string; displayName: string }[]
  }

  createUser(input: { username: string; displayName: string; passwordHash: string; isAdmin: boolean }): UserAccount {
    if (!USERNAME_PATTERN.test(input.username)) {
      fail('VALIDATION_ERROR', 400, '用户名为 2 到 32 位字母、数字、点、下划线或连字符，且以字母或数字开头。')
    }
    const displayName = input.displayName.trim()
    if (!displayName || displayName.length > 100) fail('VALIDATION_ERROR', 400, '显示名称应为 1 到 100 个字符。')
    if (this.findUserByUsername(input.username)) fail('STATE_CONFLICT', 409, '该用户名已存在。')
    const id = randomUUID()
    const now = new Date().toISOString()
    this.db.prepare(`
      INSERT INTO users (id, username, display_name, password_hash, is_admin, disabled, password_changed_at, created_at)
      VALUES (?, ?, ?, ?, ?, 0, ?, ?)
    `).run(id, input.username, displayName, input.passwordHash, input.isAdmin ? 1 : 0, now, now)
    return publicUser(this.getUser(id)!)
  }

  /** 首个管理员只能在没有任何账号时创建；用写锁保证并发初始化只成功一次。 */
  createFirstAdmin(input: { username: string; displayName: string; passwordHash: string }): UserAccount {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (this.countUsers() > 0) fail('STATE_CONFLICT', 409, '系统已经初始化，请直接登录。')
      const user = this.createUser({ ...input, isAdmin: true })
      this.db.exec('COMMIT')
      return user
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  updateUser(id: string, patch: { displayName?: string; isAdmin?: boolean; disabled?: boolean; passwordHash?: string }): UserAccount {
    const user = this.getUser(id)
    if (!user) fail('NOT_FOUND', 404, '找不到该用户。')
    const displayName = patch.displayName === undefined ? user.displayName : patch.displayName.trim()
    if (!displayName || displayName.length > 100) fail('VALIDATION_ERROR', 400, '显示名称应为 1 到 100 个字符。')
    const isAdmin = patch.isAdmin ?? user.isAdmin
    const disabled = patch.disabled ?? user.disabled
    if (user.isAdmin && !user.disabled && (!isAdmin || disabled) && this.countActiveAdmins() <= 1) {
      fail('STATE_CONFLICT', 409, '至少需要保留一个启用的管理员。')
    }
    const now = new Date().toISOString()
    this.db.prepare(`
      UPDATE users SET display_name = ?, is_admin = ?, disabled = ?,
        password_hash = COALESCE(?, password_hash),
        password_changed_at = CASE WHEN ? IS NULL THEN password_changed_at ELSE ? END
      WHERE id = ?
    `).run(displayName, isAdmin ? 1 : 0, disabled ? 1 : 0, patch.passwordHash ?? null, patch.passwordHash ?? null, now, id)
    if (disabled || patch.passwordHash) this.revokeUserSessions(id)
    return publicUser(this.getUser(id)!)
  }

  setPassword(userId: string, passwordHash: string, keepSessionId?: string): void {
    const now = new Date().toISOString()
    this.db.prepare('UPDATE users SET password_hash = ?, password_changed_at = ? WHERE id = ?').run(passwordHash, now, userId)
    this.revokeUserSessions(userId, keepSessionId)
  }

  // ----- 会话 -----

  createSession(userId: string, userAgent: string | undefined): { token: string; expiresAt: string; sessionId: string } {
    const token = randomBytes(32).toString('base64url')
    const id = randomUUID()
    const now = Date.now()
    const createdAt = new Date(now).toISOString()
    const absolute = new Date(now + this.policy.absoluteHours * hour).toISOString()
    const expiresAt = new Date(Math.min(now + this.policy.idleHours * hour, Date.parse(absolute))).toISOString()
    this.db.prepare(`
      INSERT INTO user_sessions (id, user_id, token_hash, created_at, last_seen_at, expires_at, absolute_expires_at, user_agent)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, userId, hashToken(token), createdAt, createdAt, expiresAt, absolute, userAgent?.slice(0, 300) ?? null)
    // 顺手清理早已失效的会话记录，避免表无限增长。
    this.db.prepare(`
      DELETE FROM user_sessions WHERE user_id = ? AND (revoked_at IS NOT NULL OR expires_at < ?) AND created_at < ?
    `).run(userId, createdAt, new Date(now - 30 * 24 * hour).toISOString())
    return { token, expiresAt, sessionId: id }
  }

  resolveSessionToken(token: string): Actor | undefined {
    if (!token || token.length > 200) return undefined
    const row = this.db.prepare(`
      SELECT ${sessionColumns} FROM user_sessions WHERE token_hash = ?
    `).get(hashToken(token)) as SessionRow | undefined
    if (!row || row.revokedAt) return undefined
    const now = Date.now()
    if (Date.parse(row.expiresAt) <= now || Date.parse(row.absoluteExpiresAt) <= now) return undefined
    const user = this.getUser(row.userId)
    if (!user || user.disabled) return undefined
    if (now - Date.parse(row.lastSeenAt) >= touchIntervalMs) {
      const expiresAt = new Date(Math.min(now + this.policy.idleHours * hour, Date.parse(row.absoluteExpiresAt))).toISOString()
      this.db.prepare('UPDATE user_sessions SET last_seen_at = ?, expires_at = ? WHERE id = ? AND revoked_at IS NULL')
        .run(new Date(now).toISOString(), expiresAt, row.id)
    }
    return this.actorForUser(user, row.id)
  }

  actorForUser(user: UserAccount, sessionId?: string): Actor {
    const memberships = this.membershipsOf(user.id)
    const union = new Set<ProjectRole>()
    for (const roles of memberships.values()) for (const role of roles) union.add(role)
    return {
      id: user.username,
      name: user.displayName,
      roles: union,
      projects: new Set(memberships.keys()),
      projectRoles: memberships,
      isAdmin: user.isAdmin,
      kind: 'user',
      userId: user.id,
      sessionId,
    }
  }

  listSessions(userId: string, currentSessionId: string | undefined): UserSession[] {
    const now = new Date().toISOString()
    const rows = this.db.prepare(`
      SELECT ${sessionColumns} FROM user_sessions
      WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ? AND absolute_expires_at > ?
      ORDER BY last_seen_at DESC
    `).all(userId, now, now) as unknown as SessionRow[]
    return rows.map((row) => ({
      id: row.id,
      createdAt: row.createdAt,
      lastSeenAt: row.lastSeenAt,
      expiresAt: row.expiresAt,
      userAgent: row.userAgent,
      current: row.id === currentSessionId,
    }))
  }

  revokeSession(userId: string, sessionId: string): boolean {
    const { changes } = this.db.prepare(`
      UPDATE user_sessions SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL
    `).run(new Date().toISOString(), sessionId, userId)
    return changes > 0
  }

  revokeUserSessions(userId: string, exceptSessionId?: string): void {
    this.db.prepare(`
      UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND id IS NOT ?
    `).run(new Date().toISOString(), userId, exceptSessionId ?? null)
  }

  // ----- 项目成员 -----

  membershipsOf(userId: string): Map<string, ReadonlySet<ProjectRole>> {
    const rows = this.db.prepare(`
      SELECT m.project_id AS projectId, m.roles_json AS rolesJson
      FROM project_members m JOIN projects p ON p.id = m.project_id
      WHERE m.user_id = ?
    `).all(userId) as unknown as { projectId: string; rolesJson: string }[]
    return new Map(rows.map((row) => [row.projectId, new Set(JSON.parse(row.rolesJson) as ProjectRole[])]))
  }

  listMembers(projectId: string): ProjectMember[] {
    const rows = this.db.prepare(`
      SELECT m.project_id AS projectId, m.user_id AS userId, u.username, u.display_name AS displayName,
        m.roles_json AS rolesJson, u.disabled, m.added_by AS addedBy, m.created_at AS createdAt, m.updated_at AS updatedAt
      FROM project_members m JOIN users u ON u.id = m.user_id
      WHERE m.project_id = ?
      ORDER BY u.username
    `).all(projectId) as unknown as (Omit<ProjectMember, 'roles' | 'disabled'> & { rolesJson: string; disabled: number })[]
    return rows.map(({ rolesJson, disabled, ...rest }) => ({ ...rest, roles: JSON.parse(rolesJson), disabled: disabled === 1 }))
  }

  private ownerCount(projectId: string): number {
    const members = this.listMembers(projectId)
    return members.filter((member) => member.roles.includes('owner') && !member.disabled).length
  }

  setMember(projectId: string, username: string, roles: ProjectRole[], addedBy: string, allowOrphan = false): ProjectMember {
    const user = this.findUserByUsername(username)
    if (!user) fail('NOT_FOUND', 404, `找不到用户 ${username}。`)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const existing = this.listMembers(projectId).find((member) => member.userId === user.id)
      if (existing?.roles.includes('owner') && !roles.includes('owner') && !allowOrphan && this.ownerCount(projectId) <= 1) {
        fail('STATE_CONFLICT', 409, '项目至少需要保留一名负责人。')
      }
      const now = new Date().toISOString()
      this.db.prepare(`
        INSERT INTO project_members (project_id, user_id, roles_json, added_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (project_id, user_id) DO UPDATE SET roles_json = excluded.roles_json, updated_at = excluded.updated_at
      `).run(projectId, user.id, JSON.stringify(roles), addedBy, now, now)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    return this.listMembers(projectId).find((member) => member.userId === user.id)!
  }

  removeMember(projectId: string, username: string, allowOrphan = false): void {
    const user = this.findUserByUsername(username)
    if (!user) fail('NOT_FOUND', 404, `找不到用户 ${username}。`)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const existing = this.listMembers(projectId).find((member) => member.userId === user.id)
      if (!existing) fail('NOT_FOUND', 404, '该用户不是项目成员。')
      if (existing.roles.includes('owner') && !allowOrphan && this.ownerCount(projectId) <= 1) {
        fail('STATE_CONFLICT', 409, '项目至少需要保留一名负责人。')
      }
      this.db.prepare('DELETE FROM project_members WHERE project_id = ? AND user_id = ?').run(projectId, user.id)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
}
