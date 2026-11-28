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
  assert.equal(res.status, 404)
  assert.equal((await res.json()).code, 'NOT_IMPLEMENTED')
}))

// ── 单台设备查询（不是目录）────────────────────────────────────

test('GET /api/v1/devices/:id 返回 identityKey 与在线状态', withHarness(async (harness) => {
  const deviceId = '01JGXQ000000000000000000D1'
  // 登记一台 host
  const login = await (await fetch(`${harness.base}/api/v1/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'probe@local.test', password: 'probe-only-local-2026' }),
  })).json()
  await fetch(`${harness.base}/api/v1/devices/register`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${login.token}` },
    body: JSON.stringify({ v: 1, device: { deviceId, name: 'h', role: 'host', platform: 'linux', identityKey: 'A'.repeat(43) } }),
  })

  const res = await fetch(`${harness.base}/api/v1/devices/${deviceId}`)
  assert.equal(res.status, 200)
  const body = await res.json()
  // **identityKey 必须在** —— client 靠它发起 Noise 握手。
  assert.equal(body.identityKey, 'A'.repeat(43))
  // 没连 WS，所以离线
  assert.equal(body.online, false)
}))

test('不存在的设备 → 404，不是「存在但离线」', withHarness(async (harness) => {
  const res = await fetch(`${harness.base}/api/v1/devices/01JGXQ000000000000000000ZZ`)
  // 两种情形对 client 的意义不同：不存在 = 这个 hostId 是错的；
  // 离线 = 找对了但人不在。
  assert.equal(res.status, 404)
  assert.equal((await res.json()).error.code, 'DEVICE_NOT_FOUND')
}))

test('没有列表端点 —— 我们的客户端不从列表选 host', withHarness(async (harness) => {
  const res = await fetch(`${harness.base}/api/v1/devices`)
  // 上游有这一条；我们刻意没有：选择已经在 passkey 里做完了。
  assert.equal(res.status, 404)
}))
