import {
  BadRequestException, Body, Controller, Delete, Get, Inject, Module, NotFoundException, Param, ParseUUIDPipe, Post, Put,
} from '@nestjs/common'
import type { CreateProjectInput, Project } from '@archguard/contracts'
import { canAccessProject, canManageProject, type Actor } from '../changes/actor'
import { fail, toHttpException } from '../changes/errors'
import { SqliteStore } from '../storage/sqlite-store'
import { StorageModule } from '../storage/storage.module'
import { AuthStore } from '../auth/auth-store'
import { CurrentActor } from '../auth/auth.guard'

function requireManager(actor: Actor | undefined, projectId: string): void {
  if (!actor) fail('NOT_AUTHENTICATED', 401, '请先登录，或会话已过期。')
  // 演示令牌只用于本地开发，沿用原先“可访问即可维护项目”的行为。
  if (actor.kind === 'demo' ? !canAccessProject(actor, projectId) : !canManageProject(actor, projectId)) {
    fail('FORBIDDEN', 403, '只有项目负责人或系统管理员可以修改或删除项目。')
  }
}

function parseProjectInput(body: unknown, existingRepositoryUrl?: string): CreateProjectInput {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequestException('请输入项目名称和 Git 仓库地址。')
  }

  const input = body as Record<string, unknown>
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (name.length < 1 || name.length > 100) {
    throw new BadRequestException('项目名称应为 1 到 100 个字符。')
  }

  const repositoryUrl = typeof input.repositoryUrl === 'string' ? input.repositoryUrl.trim() : ''
  // URL normalization can make an existing address longer than the original input.
  if (repositoryUrl.length > 2048 && repositoryUrl !== existingRepositoryUrl) {
    throw new BadRequestException('Git 仓库地址过长。')
  }

  let url: URL
  try {
    url = new URL(repositoryUrl)
  } catch {
    throw new BadRequestException('请输入有效的 HTTPS Git 仓库地址。')
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      url.pathname === '/') {
    throw new BadRequestException('请输入不含凭据、查询参数或片段的 HTTPS Git 仓库地址。')
  }

  return { name, repositoryUrl: url.href }
}

@Controller('projects')
class ProjectsController {
  constructor(
    @Inject(SqliteStore) private readonly store: SqliteStore,
    @Inject(AuthStore) private readonly auth: AuthStore,
  ) {}

  /** 只返回当前身份能访问的项目；系统管理员可以看到全部项目。 */
  @Get()
  list(@CurrentActor() actor: Actor | undefined): Project[] {
    const projects = this.store.listProjects()
    if (!actor) return []
    return projects.filter((project) => canAccessProject(actor, project.id))
  }

  /** 任何登录用户都可以登记项目，登记人自动成为项目负责人、成员和审批人。 */
  @Post()
  create(@Body() body: unknown, @CurrentActor() actor: Actor | undefined): Project {
    const input = parseProjectInput(body)
    const project = this.store.createProject(input)
    if (actor?.kind === 'user') {
      try {
        this.auth.setMember(project.id, actor.id, ['member', 'approver', 'owner'], actor.id, true)
      } catch (error) {
        this.store.deleteProject(project.id)
        throw toHttpException(error)
      }
    }
    return project
  }

  @Put(':projectId')
  update(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Body() body: unknown,
    @CurrentActor() actor: Actor | undefined,
  ): Project {
    try {
      requireManager(actor, projectId)
    } catch (error) {
      throw toHttpException(error)
    }
    const existingRepositoryUrl = this.store.getProject(projectId)?.repositoryUrl
    const project = this.store.updateProject(projectId, parseProjectInput(body, existingRepositoryUrl))
    if (!project) throw new NotFoundException('找不到该项目。')
    return project
  }

  @Delete(':projectId')
  delete(@Param('projectId', ParseUUIDPipe) projectId: string, @CurrentActor() actor: Actor | undefined): { id: string } {
    try {
      requireManager(actor, projectId)
      if (!this.store.deleteProject(projectId)) throw new NotFoundException('找不到该项目。')
    } catch (error) {
      throw toHttpException(error)
    }
    return { id: projectId }
  }
}

@Module({ imports: [StorageModule], controllers: [ProjectsController] })
export class ProjectsModule {}
