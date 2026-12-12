import { useIdentity } from './identity'

/** 页面读取当前演示身份；无登录，身份在右上角切换。 */
export function useActorSession() {
  return { actor: useIdentity().actor }
}
