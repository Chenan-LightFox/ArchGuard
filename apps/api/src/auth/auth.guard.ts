import {
  HttpException,
  Inject,
  Injectable,
  SetMetadata,
  createParamDecorator,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common'
import { Reflector } from '@nestjs/core'
import { ActorResolver, canAccessProject, type Actor } from '../changes/actor'

const PUBLIC_KEY = 'archguard:public'
const ADMIN_KEY = 'archguard:admin'

/** 无需登录即可访问的接口（健康检查、登录、初始化）。 */
export const Public = () => SetMetadata(PUBLIC_KEY, true)
/** 仅系统管理员可访问的接口。 */
export const AdminOnly = () => SetMetadata(ADMIN_KEY, true)

/** 前端使用的令牌请求头；反向代理剥离 Authorization 时仍可传递会话令牌。 */
export const TOKEN_HEADER = 'x-archguard-token'

export interface AuthenticatedRequest {
  headers: Record<string, string | string[] | undefined>
  params?: Record<string, string | undefined>
  actor?: Actor
}

export const CurrentActor = createParamDecorator((_data: unknown, context: ExecutionContext): Actor | undefined =>
  context.switchToHttp().getRequest<AuthenticatedRequest>().actor)

function denied(code: string, status: number, message: string): HttpException {
  return new HttpException({ code, message }, status)
}

/**
 * 全局身份守卫：除标记 @Public 的接口外都要求有效会话；
 * 路径含 :projectId 时还要求是该项目成员（系统管理员除外）。
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(ActorResolver) private readonly actors: ActorResolver,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== 'http') return true
    const targets = [context.getHandler(), context.getClass()]
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC_KEY, targets)) return true
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>()
    const headerToken = request.headers[TOKEN_HEADER]
    if (typeof headerToken === 'string' && headerToken.trim()) {
      // 控制器按 Authorization 读取身份；统一成 Bearer 形式，避免与站点外层认证冲突。
      request.headers.authorization = `Bearer ${headerToken.trim()}`
    }
    const authorization = request.headers.authorization
    const actor = this.actors.resolve(typeof authorization === 'string' ? authorization : undefined)
    if (!actor) throw denied('NOT_AUTHENTICATED', 401, '请先登录，或会话已过期。')
    request.actor = actor
    if (this.reflector.getAllAndOverride<boolean>(ADMIN_KEY, targets) && !actor.isAdmin) {
      throw denied('FORBIDDEN', 403, '只有系统管理员可以执行此操作。')
    }
    const projectId = request.params?.projectId
    if (typeof projectId === 'string' && !canAccessProject(actor, projectId)) {
      throw denied('FORBIDDEN', 403, '当前身份不是该项目成员。')
    }
    return true
  }
}
