import { createParamDecorator, type ExecutionContext } from '@nestjs/common'

/**
 * 读取演示身份选择头。优先使用 X-ArchGuard-Actor（部署时反向代理会剥离 Authorization），
 * 也兼容脚本使用的 `Authorization: Bearer <token>`。
 */
export const ActorHeader = createParamDecorator((_: unknown, context: ExecutionContext): string | undefined => {
  const request = context.switchToHttp().getRequest<{ headers: Record<string, string | string[] | undefined> }>()
  const value = request.headers['x-archguard-actor'] ?? request.headers.authorization
  return typeof value === 'string' ? value : undefined
})
