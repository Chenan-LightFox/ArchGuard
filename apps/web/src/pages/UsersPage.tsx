import { useEffect, useState, type FormEvent } from 'react'
import type { UserAccount } from '@archguard/contracts'
import { api } from '../api'
import { useAuth } from '../auth'

export function UsersPage() {
  const auth = useAuth()
  const [users, setUsers] = useState<UserAccount[]>([])
  const [username, setUsername] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [password, setPassword] = useState('')
  const [isAdmin, setIsAdmin] = useState(false)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [refresh, setRefresh] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    api.listUsers(controller.signal).then((items) => {
      if (!controller.signal.aborted) setUsers(items)
    }).catch((failure: unknown) => {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : '无法读取用户列表。')
    })
    return () => controller.abort()
  }, [refresh])

  async function run(key: string, action: () => Promise<unknown>, success: string) {
    setBusy(key)
    setError('')
    setNotice('')
    try {
      await action()
      setRefresh((value) => value + 1)
      setNotice(success)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '操作失败。')
    } finally {
      setBusy('')
    }
  }

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void run('create', async () => {
      await api.createUser({ username, displayName: displayName || username, password, isAdmin })
      setUsername('')
      setDisplayName('')
      setPassword('')
      setIsAdmin(false)
    }, `已创建账号 ${username}。把初始密码告知本人后，请提醒对方登录后修改。`)
  }

  function resetPassword(user: UserAccount) {
    const next = window.prompt(`为 ${user.username} 设置新密码（至少 8 位）。该用户的所有会话会被注销。`)
    if (!next) return
    void run(user.id, () => api.updateUser(user.id, { password: next }), `已重置 ${user.username} 的密码。`)
  }

  return (
    <div className="stack">
      <section className="card">
        <h2>创建账号</h2>
        <form onSubmit={create}>
          <fieldset disabled={busy === 'create'}>
            <label htmlFor="new-username">用户名</label>
            <input id="new-username" required maxLength={32} pattern="[A-Za-z0-9][A-Za-z0-9_.\-]{1,31}" value={username}
              onChange={(event) => setUsername(event.target.value)} />
            <label htmlFor="new-display">显示名称</label>
            <input id="new-display" maxLength={100} value={displayName} placeholder="默认与用户名相同"
              onChange={(event) => setDisplayName(event.target.value)} />
            <label htmlFor="new-user-password">初始密码（至少 8 位）</label>
            <input id="new-user-password" type="password" required minLength={8} maxLength={128} autoComplete="new-password"
              value={password} onChange={(event) => setPassword(event.target.value)} />
            <label className="inline-check"><input type="checkbox" checked={isAdmin} onChange={(event) => setIsAdmin(event.target.checked)} /> 系统管理员</label>
            <button className="primary">{busy === 'create' ? '创建中…' : '创建账号'}</button>
          </fieldset>
        </form>
        <p className="muted">管理员负责账号、LLM 设置和所有项目的成员管理。项目内的审批权限在「项目」页按成员单独授予。</p>
        {error && <p className="error" role="alert">{error}</p>}
        {notice && <p role="status">{notice}</p>}
      </section>
      <section className="card">
        <h2>账号列表</h2>
        <div className="scan-table"><table>
          <thead><tr><th>用户名</th><th>显示名称</th><th>状态</th><th>操作</th></tr></thead>
          <tbody>{users.map((user) => {
            const self = user.username === auth.actor?.id
            return <tr key={user.id}>
              <td><code>{user.username}</code></td>
              <td>{user.displayName}</td>
              <td>{user.disabled ? '已停用' : '启用'}{user.isAdmin ? ' · 管理员' : ''}</td>
              <td className="table-actions">
                <button className="secondary" disabled={Boolean(busy)} onClick={() => resetPassword(user)}>重置密码</button>
                <button className="secondary" disabled={Boolean(busy) || self}
                  onClick={() => void run(user.id, () => api.updateUser(user.id, { isAdmin: !user.isAdmin }),
                    user.isAdmin ? `已取消 ${user.username} 的管理员权限。` : `已设 ${user.username} 为管理员。`)}>
                  {user.isAdmin ? '取消管理员' : '设为管理员'}
                </button>
                <button className="secondary" disabled={Boolean(busy) || self}
                  onClick={() => void run(user.id, () => api.updateUser(user.id, { disabled: !user.disabled }),
                    user.disabled ? `已启用 ${user.username}。` : `已停用 ${user.username}，其会话已全部注销。`)}>
                  {user.disabled ? '启用' : '停用'}
                </button>
              </td>
            </tr>
          })}</tbody>
        </table></div>
      </section>
    </div>
  )
}
