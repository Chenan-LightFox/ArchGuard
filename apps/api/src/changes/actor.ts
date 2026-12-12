import type { DemoIdentity, SessionActor } from '@archguard/contracts'

/**
 * 演示身份：系统不做登录鉴权，请求通过 X-ArchGuard-Actor 头选择“以谁的身份操作”，
 * 未指定时使用第一个身份。身份只用于记录申请人/审批人并区分成员与审批人职责，
 * 不是安全边界，不要把服务直接暴露在公网。
 */
export interface Actor {
  id: string
  name: string
  roles: ReadonlySet<'member' | 'approver'>
  projects: ReadonlySet<string> | 'all'
}

interface ConfiguredActor {
  token: string
  actorId: string
  name: string
  roles: ('member' | 'approver')[]
  projects: string[]
}

/** 未配置 ARCHGUARD_ACTORS_JSON 时内置的两个演示身份。 */
const builtInActors: ConfiguredActor[] = [
  { token: 'u-member', actorId: 'u-member', name: '成员甲', roles: ['member'], projects: ['*'] },
  { token: 'u-approver', actorId: 'u-approver', name: '审批乙', roles: ['member', 'approver'], projects: ['*'] },
]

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
    if (!Array.isArray(roles) || !roles.length || roles.some((role) => role !== 'member' && role !== 'approver')) {
      throw new Error(`ARCHGUARD_ACTORS_JSON 第 ${index + 1} 项的 roles 应为 member/approver 数组。`)
    }
    const projects = actor.projects === undefined || actor.projects === null
      ? ['*']
      : actor.projects
    if (!Array.isArray(projects) || projects.some((project) => typeof project !== 'string' || !project.trim())) {
      throw new Error(`ARCHGUARD_ACTORS_JSON 第 ${index + 1} 项的 projects 无效。`)
    }
    return {
      token: actor.token,
      actorId: actor.actorId,
      name: actor.name.trim(),
      roles: [...new Set(roles)],
      projects: projects.map((project) => project.trim()),
    }
  })
}

/** 取出 `Bearer <值>` 中的值；不是 Bearer 格式时按原值处理。 */
export function identityKey(header: string): string {
  const value = header.trim()
  const match = /^Bearer\s+(\S+)$/i.exec(value)
  return match ? match[1] : value
}

export function toSessionActor(actor: Actor): SessionActor {
  return {
    id: actor.id,
    name: actor.name,
    roles: [...actor.roles],
    projects: actor.projects === 'all' ? 'all' : [...actor.projects],
  }
}

export class ActorResolver {
  private readonly byKey = new Map<string, Actor>()
  private readonly ordered: Actor[] = []

  constructor(actorsJson = process.env.ARCHGUARD_ACTORS_JSON) {
    const configured = parseConfiguredActors(actorsJson)
    for (const item of configured.length ? configured : builtInActors) {
      const actor: Actor = {
        id: item.actorId,
        name: item.name,
        roles: new Set(item.roles),
        projects: item.projects.length === 1 && item.projects[0] === '*' ? 'all' : new Set(item.projects),
      }
      if (!this.byKey.has(item.actorId)) this.ordered.push(actor)
      // 既可以用身份编号选择，也兼容脚本里沿用的 token。
      this.byKey.set(item.actorId, actor)
      this.byKey.set(item.token, actor)
    }
  }

  /** 按身份编号（或配置的 token）选择身份；未指定时返回默认身份，未知值返回 undefined。 */
  resolve(header: string | undefined): Actor | undefined {
    if (typeof header !== 'string' || !header.trim()) return this.ordered[0]
    return this.byKey.get(identityKey(header))
  }

  /** 可供页面切换的身份列表；只公开身份编号，不公开配置的 token。 */
  identities(): DemoIdentity[] {
    return this.ordered.map((actor) => ({ id: actor.id, name: actor.name, roles: [...actor.roles] }))
  }
}
