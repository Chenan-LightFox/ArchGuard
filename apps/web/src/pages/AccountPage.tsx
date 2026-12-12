import { useEffect, useState, type FormEvent } from 'react'
import type { UserSession } from '@archguard/contracts'
import { api } from '../api'
import { roleLabels, useAuth } from '../auth'

const time = (value: string) => new Date(value).toLocaleString('zh-CN')

export function AccountPage() {
  const auth = useAuth()
  const actor = auth.actor!
  const [sessions, setSessions] = useState<UserSession[]>([])
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [refresh, setRefresh] = useState(0)
  const isAccount = actor.authKind === 'password'

  useEffect(() => {
    if (!isAccount) return
    const controller = new AbortController()
    api.listSessions(controller.signal).then((items) => {
      if (!controller.signal.aborted) setSessions(items)
    }).catch((failure: unknown) => {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : '无法读取会话列表。')
    })
    return () => controller.abort()
  }, [isAccount, refresh])

  async function changePassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (newPassword !== confirm) {
      setError('两次输入的新密码不一致。')
      return
    }
    setBusy('password')
    setError('')
    setNotice('')
    try {
      await api.changePassword({ currentPassword, newPassword })
      setCurrentPassword('')
      setNewPassword('')
      setConfirm('')
      setRefresh((value) => value + 1)
      setNotice('密码已修改，其他设备上的会话已注销。')
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '修改密码失败。')
    } finally {
      setBusy('')
    }
  }

  async function revoke(session: UserSession) {
    setBusy(session.id)
    setError('')
    setNotice('')
    try {
      await api.revokeSession(session.id)
      setRefresh((value) => value + 1)
      setNotice('会话已注销。')
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '注销会话失败。')
    } finally {
      setBusy('')
    }
  }

  const projectRoles = Object.entries(actor.projectRoles ?? {})

  return (
    <div className="columns">
      <section className="card">
        <h2>当前身份</h2>
        <div className="metrics">
          <span>用户名 <strong>{actor.id}</strong></span>
          <span>显示名称 <strong>{actor.name}</strong></span>
          <span>身份类型 <strong>{isAccount ? '账号登录' : '演示令牌'}</strong></span>
          {actor.isAdmin && <span>系统角色 <strong>管理员</strong></span>}
        </div>
        <p className="muted">
          {projectRoles.length
            ? `参与 ${projectRoles.length} 个项目：${projectRoles.map(([, roles]) => roles.map((role) => roleLabels[role]).join('/')).join('；')}`
            : actor.projects === 'all' ? '演示令牌可访问全部项目。' : '尚未加入任何项目，请联系项目负责人或管理员。'}
        </p>
        <button className="secondary" onClick={() => void auth.logout()}>退出登录</button>
        {isAccount && (
          <form onSubmit={(event) => void changePassword(event)}>
            <h3>修改密码</h3>
            <fieldset disabled={busy === 'password'}>
              <label htmlFor="current-password">当前密码</label>
              <input id="current-password" type="password" required autoComplete="current-password" value={currentPassword}
                onChange={(event) => setCurrentPassword(event.target.value)} />
              <label htmlFor="new-password">新密码（至少 8 位）</label>
              <input id="new-password" type="password" required minLength={8} maxLength={128} autoComplete="new-password"
                value={newPassword} onChange={(event) => setNewPassword(event.target.value)} />
              <label htmlFor="confirm-password">确认新密码</label>
              <input id="confirm-password" type="password" required minLength={8} maxLength={128} autoComplete="new-password"
                value={confirm} onChange={(event) => setConfirm(event.target.value)} />
              <button className="primary">{busy === 'password' ? '保存中…' : '修改密码'}</button>
            </fieldset>
          </form>
        )}
        {error && <p className="error" role="alert">{error}</p>}
        {notice && <p role="status">{notice}</p>}
      </section>
      {isAccount && (
        <section className="card">
          <h2>登录会话</h2>
          <p className="muted">每个浏览器标签页登录都会产生一个会话。不认识的会话可以直接注销。</p>
          <div className="scan-table"><table>
            <thead><tr><th>设备</th><th>最近使用</th><th>到期</th><th /></tr></thead>
            <tbody>{sessions.map((session) => <tr key={session.id}>
              <td>{session.userAgent ? session.userAgent.slice(0, 60) : '未知设备'}{session.current && <strong>（当前）</strong>}</td>
              <td>{time(session.lastSeenAt)}</td>
              <td>{time(session.expiresAt)}</td>
              <td>{!session.current && <button className="secondary" disabled={busy === session.id}
                onClick={() => void revoke(session)}>注销</button>}</td>
            </tr>)}</tbody>
          </table></div>
        </section>
      )}
    </div>
  )
}
