import { useState, type FormEvent } from 'react'
import { useAuth } from '../auth'

export function LoginPage() {
  const auth = useAuth()
  const [username, setUsername] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [setupCode, setSetupCode] = useState('')
  const [demoToken, setDemoToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const setupRequired = auth.status?.setupRequired

  async function run(action: () => Promise<void>) {
    setBusy(true)
    setError('')
    try {
      await action()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '登录失败。')
    } finally {
      setBusy(false)
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (setupRequired) {
      if (password !== confirm) {
        setError('两次输入的密码不一致。')
        return
      }
      void run(() => auth.setup({ setupCode, username, displayName: displayName || username, password }))
    } else {
      void run(async () => {
        await auth.login(username, password)
        setPassword('')
      })
    }
  }

  return (
    <div className="login-screen">
      <section className="card login-card">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">A</span>
          <strong>ArchGuard</strong>
        </div>
        {!auth.status && auth.checking && <p className="muted" role="status">正在连接 API…</p>}
        {auth.statusError && (
          <div className="notice">
            <p className="error" role="alert">{auth.statusError}</p>
            <button className="secondary" type="button" onClick={auth.retry}>重试</button>
          </div>
        )}
        {auth.status && (
          <>
            <h1>{setupRequired ? '创建管理员账号' : '登录'}</h1>
            {auth.expired && <p className="error" role="alert">会话已过期或已在其他地方注销，请重新登录。</p>}
            {setupRequired && (
              <p className="muted">系统还没有账号。初始化码在 API 启动日志中（或部署时设置的 ARCHGUARD_SETUP_CODE），只用于创建第一个管理员。</p>
            )}
            <form onSubmit={submit}>
              <fieldset disabled={busy}>
                {setupRequired && <>
                  <label htmlFor="setup-code">初始化码</label>
                  <input id="setup-code" autoComplete="off" required value={setupCode} onChange={(event) => setSetupCode(event.target.value)} />
                </>}
                <label htmlFor="login-username">用户名</label>
                <input id="login-username" autoComplete="username" required maxLength={32} value={username}
                  onChange={(event) => setUsername(event.target.value)} />
                {setupRequired && <>
                  <label htmlFor="login-display">显示名称</label>
                  <input id="login-display" maxLength={100} value={displayName} placeholder="默认与用户名相同"
                    onChange={(event) => setDisplayName(event.target.value)} />
                </>}
                <label htmlFor="login-password">密码</label>
                <input id="login-password" type="password" required minLength={setupRequired ? 8 : undefined} maxLength={128}
                  autoComplete={setupRequired ? 'new-password' : 'current-password'} value={password}
                  onChange={(event) => setPassword(event.target.value)} />
                {setupRequired && <>
                  <label htmlFor="login-confirm">确认密码</label>
                  <input id="login-confirm" type="password" required minLength={8} maxLength={128} autoComplete="new-password"
                    value={confirm} onChange={(event) => setConfirm(event.target.value)} />
                </>}
                <button className="primary">{busy ? '处理中…' : setupRequired ? '创建并登录' : '登录'}</button>
              </fieldset>
              {error && <p className="error" role="alert">{error}</p>}
            </form>
            {auth.status.demoTokensEnabled && (
              <details className="scan-details">
                <summary>使用演示令牌（仅开发环境）</summary>
                <form onSubmit={(event) => { event.preventDefault(); void run(() => auth.loginWithDemoToken(demoToken)) }}>
                  <label htmlFor="demo-token">演示令牌</label>
                  <input id="demo-token" type="password" autoComplete="off" value={demoToken}
                    onChange={(event) => setDemoToken(event.target.value)} />
                  <button className="secondary" disabled={busy}>使用令牌进入</button>
                </form>
              </details>
            )}
            <p className="muted">会话闲置 {auth.status.sessionTtlHours} 小时后失效，关闭浏览器标签页后需要重新登录。</p>
          </>
        )}
      </section>
    </div>
  )
}
