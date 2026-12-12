import type { ProjectRole, SessionActor } from '@archguard/contracts'

export type { ProjectRole }

export interface Actor {
  /** 写入审批、提交和实施记录的身份标识：账号用户名或演示令牌的 actorId。 */
  id: string
  name: string
  /** 演示令牌：配置的角色；账号：所有项目角色的并集（仅用于展示）。 */
  roles: ReadonlySet<ProjectRole>
  projects: ReadonlySet<string> | 'all'
  /** 账号身份按项目授予的角色；存在时以它为准。 */
  projectRoles?: ReadonlyMap<string, ReadonlySet<ProjectRole>>
  isAdmin?: boolean
  kind?: 'user' | 'demo'
  userId?: string
  sessionId?: string
}

/** 账号会话的查找接口，由 AuthStore 实现；测试和演示可以不提供。 */
export interface SessionLookup {
  resolveSessionToken(token: string): Actor | undefined
}

const noRoles: ReadonlySet<ProjectRole> = new Set()
const projectRoles: readonly ProjectRole[] = ['member', 'approver', 'owner']

export function rolesInProject(actor: Actor, projectId: string): ReadonlySet<ProjectRole> {
  if (actor.projectRoles) return actor.projectRoles.get(projectId) ?? noRoles
  if (actor.projects === 'all' || actor.projects.has(projectId)) return actor.roles
  return noRoles
}

export function canAccessProject(actor: Actor, projectId: string): boolean {
  return Boolean(actor.isAdmin) || rolesInProject(actor, projectId).size > 0
}

export function canManageProject(actor: Actor, projectId: string): boolean {
  return Boolean(actor.isAdmin) || rolesInProject(actor, projectId).has('owner')
}

export function toSessionActor(actor: Actor): SessionActor {
  const perProject: Record<string, ProjectRole[]> = {}
  if (actor.projectRoles) {
    for (const [projectId, roles] of actor.projectRoles) perProject[projectId] = [...roles]
  } else if (actor.projects !== 'all') {
    for (const projectId of actor.projects) perProject[projectId] = [...actor.roles]
  }
  return {
    id: actor.id,
    name: actor.name,
    roles: [...actor.roles],
    projects: actor.projects === 'all' ? 'all' : [...actor.projects],
    projectRoles: perProject,
    isAdmin: Boolean(actor.isAdmin),
    authKind: actor.kind === 'user' ? 'password' : 'demo-token',
  }
}

interface ConfiguredActor {
  token: string
  actorId: string
  name: string
  roles: ProjectRole[]
  projects: string[]
  admin: boolean
}

function parseConfiguredActors(value: string | undefined): ConfiguredActor[] {
  if (!value || !value.trim()) return []
  let raw: unknown
  try {
    raw = JSON.parse(value)
  } catch {
    throw new Error('ARCHGUARD_ACTORS_JSON 不是有效的 JSON。')
  }
  if (!Array.isArray(raw) || raw.length > 200) throw new Error('ARCHGUARD_ACTORS_JSON 应为长度不超过 200 的数组。')
  return raw.map((item, index) => {
    const actor = item as Partial<ConfiguredActor> | null
    if (typeof actor?.token !== 'string' || !actor.token.trim() || actor.token.length > 512 ||
        /[\s\u0000-\u001f]/u.test(actor.token)) {
      throw new Error(`ARCHGUARD_ACTORS_JSON 第 ${index + 1} 项缺少有效的 token。`)
    }
    if (typeof actor.actorId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(actor.actorId) ||
        typeof actor.name !== 'string' || !actor.name.trim() || actor.name.length > 100) {
      throw new Error(`ARCHGUARD_ACTORS_JSON 第 ${index + 1} 项的 actorId 或 name 无效。`)
    }
    const roles = actor.roles
    if (!Array.isArray(roles) || !roles.length || roles.some((role) => !projectRoles.includes(role))) {
      throw new Error(`ARCHGUARD_ACTORS_JSON 第 ${index + 1} 项的 roles 应为 member/approver/owner 数组。`)
    }
    const projects = actor.projects === undefined || actor.projects === null
      ? ['*']
      : actor.projects
    if (!Array.isArray(projects) || projects.some((project) => typeof project !== 'string' || !project.trim())) {
      throw new Error(`ARCHGUARD_ACTORS_JSON 第 ${index + 1} 项的 projects 无效。`)
    }
    if (actor.admin !== undefined && typeof actor.admin !== 'boolean') {
      throw new Error(`ARCHGUARD_ACTORS_JSON 第 ${index + 1} 项的 admin 应为布尔值。`)
    }
    return {
      token: actor.token,
      actorId: actor.actorId,
      name: actor.name.trim(),
      roles: [...new Set(roles)],
      projects: projects.map((project) => project.trim()),
      admin: actor.admin === true,
    }
  })
}

/**
 * 把请求里的 Bearer 令牌解析为身份。先查 ARCHGUARD_ACTORS_JSON 演示令牌（仅开发与测试），
 * 再查账号登录产生的会话令牌。
 */
export class ActorResolver {
  private readonly actors: Map<string, Actor>

  constructor(tokensJson = process.env.ARCHGUARD_ACTORS_JSON, private readonly sessions?: SessionLookup) {
    this.actors = new Map()
    for (const configured of parseConfiguredActors(tokensJson)) {
      const projects = configured.projects.length === 1 && configured.projects[0] === '*'
        ? 'all'
        : new Set(configured.projects)
      this.actors.set(configured.token, {
        id: configured.actorId,
        name: configured.name,
        roles: new Set(configured.roles),
        projects,
        isAdmin: configured.admin,
        kind: 'demo',
      })
    }
  }

  resolve(header: string | undefined): Actor | undefined {
    const token = bearerToken(header)
    if (!token) return undefined
    return this.actors.get(token) ?? this.sessions?.resolveSessionToken(token)
  }

  get size(): number {
    return this.actors.size
  }
}

export function bearerToken(header: string | undefined): string | undefined {
  if (typeof header !== 'string') return undefined
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
  return match?.[1]
}
