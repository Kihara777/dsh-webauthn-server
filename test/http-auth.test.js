/**
 * 集成测试：HTTP 认证层。
 *
 * 这些测试跑在**真实的 HTTP 服务器**上（随机端口、独立状态），
 * 不是 mock。判据来自客户端代码（`server-api.ts`），不是我的印象。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHarness } from './support/harness.js'

let harness
before(async () => { harness = await createHarness() })
after(async () => { await harness.close() })

const login = (body) => fetch(`${harness.base}/api/webauthn/login/session`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

test('正确凭据返回 { account, token, expiresAt }', async () => {
  const res = await login({ email: 'probe@local.test', password: 'probe-only-local-2026' })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(typeof body.account, 'string')
  assert.equal(typeof body.token, 'string')
  assert.ok(body.token.length >= 16, 'token 短于 16 会让客户端 schema 拒绝')
  assert.ok(body.expiresAt > Date.now())
})

test('缺字段返回 400，不是 401 —— 客户端对两者分支不同', async () => {
  const missing = await login({ email: '' })
  assert.equal(missing.status, 400)
  const empty = await login({})
  assert.equal(empty.status, 400)
})

test('错密码一律 401，且不区分「账号不存在」', async () => {
  const wrongPassword = await login({ email: 'probe@local.test', password: 'nope' })
  const unknownAccount = await login({ email: 'nobody@local.test', password: 'nope' })
  assert.equal(wrongPassword.status, 401)
  assert.equal(unknownAccount.status, 401)
  // **两者的响应体必须一样**，否则就是一个账号枚举口子。
  assert.deepEqual(await wrongPassword.json(), await unknownAccount.json())
})

test('认证发现返回合法 provider 表', async () => {
  const res = await fetch(`${harness.base}/api/webauthn/providers`)
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.ok(Array.isArray(body.items))
  assert.ok(body.items.some((p) => p.id === 'passkey'))
  assert.equal(body.capabilities.devicePairing, 'dsh-pairing-v1')
})

test('认证发现必须 no-store —— 缓存住会让过期的 provider 表继续用', async () => {
  const res = await fetch(`${harness.base}/api/webauthn/providers`)
  assert.equal(res.headers.get('cache-control'), 'no-store')
})

test('设备登记返回 token 对 + 存储结论', async () => {
  const l = await login({ email: 'probe@local.test', password: 'probe-only-local-2026' })
  const { token } = await l.json()
  const res = await fetch(`${harness.base}/api/webauthn/devices`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({
      v: 1,
      device: { deviceId: '01JGXQ000000000000000000D1', name: 'd', role: 'host', platform: 'linux', identityKey: 'A'.repeat(43) },
    }),
  })
  assert.equal(res.status, 200)
  const body = await res.json()
  // ## 键集从「精确四字段」变成「至少这四个」
  //
  // 原来这条注释写的是「多一个字段就会让客户端的 .strict() 校验失败」。
  // 而 2026-12-01 她定了不再兼容 dsh-go —— 那条 .strict() 不再是我们的约束。
  //
  // 而我们**确实需要一个额外字段**：用户勾了「自动登录」而中继存不住时，
  // host 必须知道，否则它会以为勾上了，重启后一切照旧丢失。
  //
  // **四个 token 字段仍然必须一个不少** —— 断言改成「包含」而不是「等于」。
  for (const key of ['accessToken', 'accessTokenExpiresAt', 'refreshToken', 'refreshTokenExpiresAt']) {
    assert.ok(key in body, `少了 ${key}`)
  }
  // 存储结论：测试 harness 没开持久化，所以是 false。
  assert.equal(body.sessionPersisted, false)
  assert.ok(body.accessTokenExpiresAt > Date.now())
  assert.ok(body.refreshTokenExpiresAt > body.accessTokenExpiresAt, 'refresh 必须比 access 活得久')
})

// **413 必须独立实例**：这条测试会让服务器掐断连接，而 fetch 的
// keep-alive 池会把那个正在关闭的 socket 留给下一个请求 —— 后者报
// `ECONNRESET`，看起来像它自己坏了。这个坑我踩了两遍才认出来。
test('请求体过大返回 413，不是让进程吃掉', async () => {
  const isolated = await createHarness()
  try {
    const huge = 'x'.repeat(100 * 1024)
    const res = await fetch(`${isolated.base}/api/webauthn/login/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: huge, password: huge }),
    })
    assert.equal(res.status, 413)
  } finally {
    await isolated.close()
  }
})

test('坏 JSON 返回 400', async () => {
  const res = await fetch(`${harness.base}/api/webauthn/login/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{not json',
  })
  assert.equal(res.status, 400)
})

// ── 以下两条各用一个**独立的 harness** ──────────────────────────────
//
// 为什么：上面「请求体过大返回 413」那条会让服务器**中途掐断连接**
// （413 是现代 fetch 不会重试的语义）。在 `keep-alive` 复用的 socket 上，
// 下一个请求会撞上这个正在关闭的连接，表现为 `ECONNRESET`。
//
// **这不是缺陷，是连接复用的正常表现。** 但它说明：把「会掐连接」的测试
// 和别的测试放在同一个 harness 上，后者的失败看起来像自己坏了。
// 每个不同性质的测试用独立实例，失败才归因得清。
test('中继没有的端点不会假装成功', async () => {
  const isolated = await createHarness()
  try {
    const res = await fetch(`${isolated.base}/api/webauthn/devices`)
    // **2026-11-29 起是 401 而不是 404**：中继不认识的路径现在落到
    // 隧道路由层，它对无会话请求回 PASSKEY_REQUIRED。
    // 「这里没有这个端点」这个事实没变 —— 变的是谁先接住了请求。
    assert.equal(res.status, 401)
    assert.equal((await res.json()).error.code, 'PASSKEY_REQUIRED')
  } finally {
    await isolated.close()
  }
})

test('health 与 healthz 都通', async () => {
  for (const p of ['/health', '/healthz']) {
    const res = await fetch(`${harness.base}${p}`)
    assert.equal(res.status, 200, p)
  }
})
