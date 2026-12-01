/**
 * 集成测试：管理面板的 HTTP 层。
 *
 * 下面那五条规则在 `admin-api.test.js` 里已经逐条测过了 ——
 * 这里测的是**它们能不能从 HTTP 摸到**，以及页面的脚本能不能跑。
 *
 * 分开的理由：昨天的三个 bug 全在「逻辑对、但页面/路由接错了」这一层。
 * **单测绿的、接口挂错，用户看到的就是「按钮没反应」。**
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHarness } from './support/harness.js'

const withHarness = (fn) => async () => {
  const harness = await createHarness()
  try { await fn(harness) } finally { await harness.close() }
}

test('GET /admin 返回面板页面', withHarness(async (harness) => {
  const res = await fetch(`${harness.base}/admin`)
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type'), /text\/html/)
  const html = await res.text()
  assert.match(html, /设备与凭据/)
  // **页面里的脚本必须能解析** —— 昨天三个 bug 都出在这里。
  const script = html.match(/<script>([\s\S]*?)<\/script>/)
  assert.ok(script, '页面里没有脚本块')
  assert.doesNotThrow(() => new Function(script[1]), '页面脚本有语法错误')
}))

test('GET /admin/api/devices 返回空列表', withHarness(async (harness) => {
  const res = await fetch(`${harness.base}/admin/api/devices`)
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.deepEqual(body.devices, [])
}))

test('作废一条不存在的凭据 → 409 + 明确的 code', withHarness(async (harness) => {
  const res = await fetch(`${harness.base}/admin/api/revoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ credentialId: 'nope' }),
  })
  // **409 而不是 500**：这是「状态不允许」，不是服务器出错。
  assert.equal(res.status, 409)
  assert.equal((await res.json()).code, 'UNKNOWN_CREDENTIAL')
}))

test('缺 credentialId → 400', withHarness(async (harness) => {
  const res = await fetch(`${harness.base}/admin/api/revoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  })
  assert.equal(res.status, 400)
  assert.equal((await res.json()).code, 'INVALID_MESSAGE')
}))

test('断开一条没连接过的凭据 → 409 + NOT_CONNECTED', withHarness(async (harness) => {
  // 先塞一条凭据进库
  harness.credentials.put({
    credentialId: 'cred-x', publicKey: 'pk', name: '测试', hostId: 'h1', userName: 'h1',
  })
  const res = await fetch(`${harness.base}/admin/api/disconnect`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ credentialId: 'cred-x' }),
  })
  assert.equal(res.status, 409)
  assert.equal((await res.json()).code, 'NOT_CONNECTED')
}))

test('绑定端点：returnUrl 不在白名单 → 400', withHarness(async (harness) => {
  const res = await fetch(`${harness.base}/admin/api/bind`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ returnUrl: 'https://evil.example/x' }),
  })
  assert.equal(res.status, 400)
  assert.equal((await res.json()).code, 'RETURN_URL_NOT_ALLOWED')
}))

test('未知的 admin 子路径 → 404，不是静默成功', withHarness(async (harness) => {
  const res = await fetch(`${harness.base}/admin/api/nope`)
  // **/admin/* 由中继自己处理**（那条 if 在路由层之前），所以仍是 404。
  assert.equal(res.status, 404)
  assert.equal((await res.json()).code, 'NOT_IMPLEMENTED')
}))

// ── 单台设备查询（不是目录）────────────────────────────────────

test('GET /api/webauthn/devices/:id 返回 identityKey 与在线状态', withHarness(async (harness) => {
  const deviceId = '01JGXQ000000000000000000D1'
  // 登记一台 host
  const login = await (await fetch(`${harness.base}/api/webauthn/login/session`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'probe@local.test', password: 'probe-only-local-2026' }),
  })).json()
  await fetch(`${harness.base}/api/webauthn/devices`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${login.token}` },
    body: JSON.stringify({ v: 1, device: { deviceId, name: 'h', role: 'host', platform: 'linux', identityKey: 'A'.repeat(43) } }),
  })

  const res = await fetch(`${harness.base}/api/webauthn/devices/${deviceId}`)
  assert.equal(res.status, 200)
  const body = await res.json()
  // **identityKey 必须在** —— client 靠它发起 Noise 握手。
  assert.equal(body.identityKey, 'A'.repeat(43))
  // 没连 WS，所以离线
  assert.equal(body.online, false)
}))

test('不存在的设备 → 404，不是「存在但离线」', withHarness(async (harness) => {
  const res = await fetch(`${harness.base}/api/webauthn/devices/01JGXQ000000000000000000ZZ`)
  // 两种情形对 client 的意义不同：不存在 = 这个 hostId 是错的；
  // 离线 = 找对了但人不在。
  assert.equal(res.status, 404)
  assert.equal((await res.json()).error.code, 'DEVICE_NOT_FOUND')
}))

test('没有列表端点 —— 我们的客户端不从列表选 host', withHarness(async (harness) => {
  const res = await fetch(`${harness.base}/api/webauthn/devices`)
  // 上游有这一条；我们刻意没有：选择已经在 passkey 里做完了。
  //
  // **2026-11-29 起状态码从 404 变成 401**：中继不认识的路径现在会落到
  // 隧道路由层，而它对无会话请求回 401 PASSKEY_REQUIRED。
  // 「没有这个端点」这个事实没变 —— 变的是谁先接住了这个请求。
  assert.equal(res.status, 401)
  assert.match(await res.text(), /PASSKEY_REQUIRED/)
}))

test('密码登录必须显式开启 —— 由源码约定保证', () => {
  // 行为测试走不通：harness 自己实现了 login（其余测试靠它），
  // 所以「开关关掉会怎样」在本套测试里观察不到。
  //
  // 而这件事**不能没有判据** —— 它是「生产里会不会有一条密码后门」的问题。
  // 所以盯源码：开关存在、且 login 里确实检查了它。
  const src = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8')
  assert.ok(src.includes('PASSWORD_LOGIN_ENABLED'), '没有密码登录开关')
  assert.match(src, /if \(!PASSWORD_LOGIN_ENABLED\) return/, 'login 里没有检查开关')
  // 两个环境变量都必须**没有默认值** —— 有默认值等于自动开启。
  assert.ok(!/PROBE_ACCOUNT \?\?/.test(src), 'PROBE_ACCOUNT 有默认值 —— 等于默认开启')
  assert.ok(!/PROBE_PASSWORD \?\?/.test(src), 'PROBE_PASSWORD 有默认值')
})

// ── 登录之后登记这台机器 ──────────────────────────────────────

test('带账号 token 的登记授权：给出 userHandle，不偷看 hostId', withHarness(async (harness) => {
  // 密码登录的 token **没有 credentialId** —— 它说不清要登记哪台机器。
  // 这正是密码登录该退场的具体理由。
  const res = await fetch(`${harness.base}/api/webauthn/devices/grant`, {
    method: 'POST',
    headers: { authorization: `Bearer ${await harness.loginToken()}` },
  })
  assert.equal(res.status, 403)
  assert.equal((await res.json()).error.code, 'CREDENTIAL_REQUIRED')
}))

test('没带 token 的登记授权 → 401', withHarness(async (harness) => {
  const res = await fetch(`${harness.base}/api/webauthn/devices/grant`, { method: 'POST' })
  assert.equal(res.status, 401)
}))
