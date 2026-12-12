import {
  Body,
  Controller,
  Delete,
  Get,
  Global,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Module,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
} from '@nestjs/common'
import { APP_GUARD } from '@nestjs/core'
import type {
  AuthStatus,
  LoginResult,
  ProjectMember,
  UserAccount,
  UserSession,
} from '@archguard/contracts'
import { ActorResolver, canManageProject, type Actor } from '../changes/actor'
import { fail, toHttpException } from '../changes/errors'
import { SqliteStore } from '../storage/sqlite-store'
import { StorageModule } from '../storage/storage.module'
import { AuthStore, normalizeRoles, USERNAME_PATTERN } from './auth-store'
import { AdminOnly, AuthGuard, CurrentActor, Public } from './auth.guard'
import { AuthService } from './auth.service'
import { hashPassword, passwordProblem } from './passwords'

async function guarded<T>(callback: () => T | Promise<T>): Promise<T> {
  try {
    return await callback()
  } catch (error) {
    throw toHttpException(error)
  }
}

function requireUser(actor: Actor | undefined): Actor & { userId: string } {
  if (!actor) fail('NOT_AUTHENTICATED', 401, '请先登录，或会话已过期。')
  if (actor.kind !== 'user' || !actor.userId) fail('VALIDATION_ERROR', 400, '演示令牌没有账号会话，请使用账号登录。')
  return actor as Actor & { userId: string }
}

@Controller('auth')
export class AuthController {
  constructor(
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(AuthStore) private readonly store: AuthStore,
  ) {}

  @Public()
  @Get('status')
  status(): AuthStatus {
    return this.auth.status()
  }

  @Public()
  @Post('setup')
  @HttpCode(HttpStatus.OK)
  setup(@Body() body: unknown, @Headers('user-agent') userAgent: string | undefined): Promise<LoginResult> {
    return guarded(() => this.auth.setup(body, userAgent))
  }

  @Public()
  @Post('login')
  @HttpCode(HttpStatus.OK)
  login(@Body() body: unknown, @Headers('user-agent') userAgent: string | undefined): Promise<LoginResult> {
    return guarded(() => this.auth.login(body, userAgent))
  }

  @Post('logout')
  @HttpCode(HttpStatus.OK)
  logout(@CurrentActor() actor: Actor | undefined): Promise<{ ok: true }> {
    return guarded(() => {
      if (actor?.kind === 'user' && actor.userId && actor.sessionId) this.store.revokeSession(actor.userId, actor.sessionId)
      return { ok: true as const }
    })
  }

  @Get('sessions')
  sessions(@CurrentActor() actor: Actor | undefined): Promise<UserSession[]> {
    return guarded(() => {
      const user = requireUser(actor)
      return this.store.listSessions(user.userId, user.sessionId)
    })
  }

  @Delete('sessions/:sessionId')
  revokeSession(
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
    @CurrentActor() actor: Actor | undefined,
  ): Promise<{ id: string }> {
    return guarded(() => {
      const user = requireUser(actor)
      if (!this.store.revokeSession(user.userId, sessionId)) fail('NOT_FOUND', 404, '找不到该会话。')
      return { id: sessionId }
    })
  }

  @Post('password')
  @HttpCode(HttpStatus.OK)
  changePassword(@CurrentActor() actor: Actor | undefined, @Body() body: unknown): Promise<{ ok: true }> {
    return guarded(async () => {
      const user = requireUser(actor)
      await this.auth.changePassword(user.userId, user.sessionId, body)
      return { ok: true as const }
    })
  }
}

@Controller('users')
export class UsersController {
  constructor(
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(AuthStore) private readonly store: AuthStore,
  ) {}

  /** 启用账号的用户名目录：项目负责人添加成员时选择用户。 */
  @Get('directory')
  directory(): { username: string; displayName: string }[] {
    return this.store.directory()
  }

  @AdminOnly()
  @Get()
  list(): UserAccount[] {
    return this.store.listUsers()
  }

  @AdminOnly()
  @Post()
  @HttpCode(HttpStatus.CREATED)
  create(@Body() body: unknown): Promise<UserAccount> {
    return guarded(async () => {
      const input = body as Record<string, unknown> | null
      const account = this.auth.parseAccount(input)
      if (input?.isAdmin !== undefined && typeof input.isAdmin !== 'boolean') fail('VALIDATION_ERROR', 400, 'isAdmin 必须为布尔值。')
      return this.store.createUser({
        username: account.username,
        displayName: account.displayName,
        passwordHash: await hashPassword(account.password),
        isAdmin: input?.isAdmin === true,
      })
    })
  }

  @AdminOnly()
  @Patch(':userId')
  update(
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() body: unknown,
    @CurrentActor() actor: Actor | undefined,
  ): Promise<UserAccount> {
    return guarded(async () => {
      const input = body as Record<string, unknown> | null
      if (typeof input !== 'object' || input === null || Array.isArray(input)) fail('VALIDATION_ERROR', 400, '请求体应为对象。')
      for (const key of ['isAdmin', 'disabled'] as const) {
        if (input[key] !== undefined && typeof input[key] !== 'boolean') fail('VALIDATION_ERROR', 400, `${key} 必须为布尔值。`)
      }
      if (input.displayName !== undefined && typeof input.displayName !== 'string') fail('VALIDATION_ERROR', 400, '显示名称必须是文本。')
      if (actor?.userId === userId && (input.disabled === true || input.isAdmin === false)) {
        fail('STATE_CONFLICT', 409, '不能停用自己或取消自己的管理员权限。')
      }
      let passwordHash: string | undefined
      if (input.password !== undefined) {
        const problem = passwordProblem(input.password)
        if (problem) fail('VALIDATION_ERROR', 400, problem)
        passwordHash = await hashPassword(input.password as string)
      }
      return this.store.updateUser(userId, {
        displayName: input.displayName as string | undefined,
        isAdmin: input.isAdmin as boolean | undefined,
        disabled: input.disabled as boolean | undefined,
        passwordHash,
      })
    })
  }
}

@Controller('projects/:projectId/members')
export class ProjectMembersController {
  constructor(
    @Inject(AuthStore) private readonly store: AuthStore,
    @Inject(SqliteStore) private readonly projects: SqliteStore,
  ) {}

  private requireProject(projectId: string): void {
    if (!this.projects.hasProject(projectId)) fail('NOT_FOUND', 404, '找不到该项目。')
  }

  private requireManager(actor: Actor | undefined, projectId: string): Actor {
    if (!actor) fail('NOT_AUTHENTICATED', 401, '请先登录，或会话已过期。')
    if (!canManageProject(actor, projectId)) fail('FORBIDDEN', 403, '只有项目负责人或系统管理员可以管理成员。')
    return actor
  }

  @Get()
  list(@Param('projectId', ParseUUIDPipe) projectId: string): Promise<ProjectMember[]> {
    return guarded(() => {
      this.requireProject(projectId)
      return this.store.listMembers(projectId)
    })
  }

  @Put(':username')
  set(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('username') username: string,
    @Body() body: unknown,
    @CurrentActor() actor: Actor | undefined,
  ): Promise<ProjectMember> {
    return guarded(() => {
      this.requireProject(projectId)
      const manager = this.requireManager(actor, projectId)
      if (!USERNAME_PATTERN.test(username)) fail('VALIDATION_ERROR', 400, '用户名格式无效。')
      const roles = normalizeRoles((body as { roles?: unknown } | null)?.roles)
      return this.store.setMember(projectId, username, roles, manager.id, Boolean(manager.isAdmin))
    })
  }

  @Delete(':username')
  remove(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('username') username: string,
    @CurrentActor() actor: Actor | undefined,
  ): Promise<{ username: string }> {
    return guarded(() => {
      this.requireProject(projectId)
      const manager = this.requireManager(actor, projectId)
      if (!USERNAME_PATTERN.test(username)) fail('VALIDATION_ERROR', 400, '用户名格式无效。')
      this.store.removeMember(projectId, username, Boolean(manager.isAdmin))
      return { username }
    })
  }
}

@Global()
@Module({
  imports: [StorageModule],
  controllers: [AuthController, UsersController, ProjectMembersController],
  providers: [
    { provide: AuthStore, inject: [SqliteStore], useFactory: (store: SqliteStore) => new AuthStore(store) },
    {
      provide: ActorResolver,
      inject: [AuthStore],
      useFactory: (sessions: AuthStore) => new ActorResolver(process.env.ARCHGUARD_ACTORS_JSON, sessions),
    },
    {
      provide: AuthService,
      inject: [AuthStore, ActorResolver],
      useFactory: (store: AuthStore, actors: ActorResolver) => new AuthService(store, actors),
    },
    { provide: APP_GUARD, useClass: AuthGuard },
  ],
  exports: [AuthStore, ActorResolver, AuthService],
})
export class AuthModule {}
