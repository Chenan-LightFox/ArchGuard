import { useEffect, useState, type FormEvent } from 'react'
import type { Project, ProjectMember, ProjectRole } from '@archguard/contracts'
import { api } from '../api'
import { canManageProject, roleLabels, useAuth } from '../auth'

const grantable: ProjectRole[] = ['approver', 'owner']

export function ProjectMembersPanel({ project }: { project: Project }) {
  const auth = useAuth()
  const [members, setMembers] = useState<ProjectMember[]>([])
  const [directory, setDirectory] = useState<{ username: string; displayName: string }[]>([])
  const [username, setUsername] = useState('')
  const [roles, setRoles] = useState<ProjectRole[]>(['member'])
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [refresh, setRefresh] = useState(0)
  const manageable = canManageProject(auth.actor, project.id)

  useEffect(() => {
    const controller = new AbortController()
    Promise.all([
      api.listMembers(project.id, controller.signal),
      manageable ? api.userDirectory(controller.signal) : Promise.resolve([]),
    ]).then(([list, users]) => {
      if (controller.signal.aborted) return
      setMembers(list)
      setDirectory(users)
      setError('')
    }).catch((failure: unknown) => {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : '无法读取项目成员。')
    })
    return () => controller.abort()
  }, [project.id, manageable, refresh])

  async function run(key: string, action: () => Promise<unknown>) {
    setBusy(key)
    setError('')
    try {
      await action()
      setRefresh((value) => value + 1)
      await auth.refreshActor()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '操作失败。')
    } finally {
      setBusy('')
    }
  }

  function toggle(member: ProjectMember, role: ProjectRole) {
    const next = member.roles.includes(role) ? member.roles.filter((item) => item !== role) : [...member.roles, role]
    void run(member.username, () => api.setMember(project.id, member.username, next))
  }

  function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!username) return
    void run('add', async () => {
      await api.setMember(project.id, username, roles)
      setUsername('')
      setRoles(['member'])
    })
  }

  const candidates = directory.filter((user) => !members.some((member) => member.username.toLowerCase() === user.username.toLowerCase()))

  return (
    <section className="card">
      <h2>「{project.name}」成员</h2>
      <p className="muted">所有成员都能创建变更申请；审批人可以审批他人的申请；负责人可以修改项目和管理成员。</p>
      <div className="scan-table"><table>
        <thead><tr><th>成员</th><th>审批人</th><th>负责人</th><th /></tr></thead>
        <tbody>{members.map((member) => <tr key={member.userId}>
          <td><strong>{member.displayName}</strong> <code>{member.username}</code>{member.disabled && '（已停用）'}</td>
          {grantable.map((role) => <td key={role}>
            <input type="checkbox" aria-label={`${member.username} ${roleLabels[role]}`} checked={member.roles.includes(role)}
              disabled={!manageable || Boolean(busy)} onChange={() => toggle(member, role)} />
          </td>)}
          <td>{manageable && <button className="secondary" disabled={Boolean(busy)}
            onClick={() => {
              if (window.confirm(`把 ${member.username} 移出项目？其历史申请和审批记录会保留。`)) {
                void run(member.username, () => api.removeMember(project.id, member.username))
              }
            }}>移出</button>}</td>
        </tr>)}</tbody>
      </table></div>
      {!members.length && <p className="muted">还没有账号成员。{auth.actor?.authKind === 'demo-token' ? '演示令牌的权限来自 ARCHGUARD_ACTORS_JSON。' : ''}</p>}
      {manageable && (
        <form onSubmit={add}>
          <label htmlFor="member-username">添加成员</label>
          <select id="member-username" required value={username} onChange={(event) => setUsername(event.target.value)}>
            <option value="">选择账号</option>
            {candidates.map((user) => <option key={user.username} value={user.username}>{user.displayName}（{user.username}）</option>)}
          </select>
          <div className="role-checks">
            {grantable.map((role) => <label className="inline-check" key={role}>
              <input type="checkbox" checked={roles.includes(role)}
                onChange={(event) => setRoles((current) => event.target.checked ? [...current, role] : current.filter((item) => item !== role))} />
              {roleLabels[role]}
            </label>)}
          </div>
          <button className="primary" disabled={busy === 'add' || !username}>{busy === 'add' ? '添加中…' : '添加成员'}</button>
        </form>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  )
}
