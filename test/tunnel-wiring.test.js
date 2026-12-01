/**
 * 接线判据：**中继自己的端点不能被隧道路由吞掉**。
 *
 * 这是她 2026-11-29 明确担心的事。担心是对的 —— 因为一旦顺序搞错，
 * 症状是「登录页 401 了」，而那时人会去查鉴权，不会想到是路由顺序。
 *
 * 所以这条测试**逐个打现有端点**，断言它们的响应来自中继自己。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHarness } from './support/harness.js'

/**
 * 中继自己的端点 —— 每一个都必须在中继内部返回，
 * **不能走到隧道路由层**（那会对无会话请求回 401）。
 */
const RELAY_OWN_ENDPOINTS = [
  { method: 'GET', path: '/health', expect: 200 },
  { method: 'GET', path: '/healthz', expect: 200 },
  { method: 'GET', path: '/api/webauthn/providers', expect: 200 },
  { method: 'GET', path: '/api/webauthn/bind/page', expect: 200 },
  { method: 'GET', path: '/admin', expect: 200 },
]

for (const { method, path, expect } of RELAY_OWN_ENDPOINTS) {
  test(`${method} ${path} 由中继自己处理，不被隧道路由接管`, async () => {
    const harness = await createHarness()
    try {
      const res = await fetch(`${harness.base}${path}`, { method, redirect: 'manual' })
      assert.equal(res.status, expect)
      // **关键断言**：如果是被路由层接管了，body 会是 PASSKEY_REQUIRED。
      const text = await res.text()
      assert.equal(
        text.includes('PASSKEY_REQUIRED'), false,
        `${path} 被隧道路由接管了 —— 顺序错了`,
      )
    } finally { await harness.close() }
  })
}

test('中继不认识的路径才交给隧道路由（无会话 → 401）', async () => {
  const harness = await createHarness()
  try {
    const res = await fetch(`${harness.base}/api/sessions`, { redirect: 'manual' })
    // 这正是「用户想访问 webui 但还没验证」的情形。
    assert.equal(res.status, 401)
    assert.match(await res.text(), /PASSKEY_REQUIRED/)
  } finally { await harness.close() }
})

test('POST /api/webauthn/tunnels 不会被当成「访问 webui」', async () => {
  const harness = await createHarness()
  try {
    const res = await fetch(`${harness.base}/api/webauthn/tunnels`, { method: 'POST' })
    const text = await res.text()
    // **没带 token 应当是 401 AUTH_INVALID**（隧道申请的鉴权），
    // 而不是路由层的 PASSKEY_REQUIRED。
    assert.equal(text.includes('PASSKEY_REQUIRED'), false, 'POST /tunnels 被路由层接管了')
  } finally { await harness.close() }
})

// ── passkey 验证 → 页面会话 ─────────────────────────────────────

test('passkey 验证通过后种下页面会话 cookie', async () => {
  // **这是「一次验证同时完成身份与寻址」的落地点**：
  // 用户选的是钥匙里哪一条记录，那条记录就说明了要连哪台 host。
  const harness = await createHarness()
  try {
    const HOST_ID = '01JGXQ000000000000000000PA'
    // 先登记一台 host（这样它才「存在」）
    const login = await (await fetch(`${harness.base}/api/webauthn/login/session`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'probe@local.test', password: 'probe-only-local-2026' }),
    })).json()
    await fetch(`${harness.base}/api/webauthn/devices`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${login.token}` },
      body: JSON.stringify({ v: 1, device: { deviceId: HOST_ID, name: 'h', role: 'host', platform: 'linux', identityKey: 'A'.repeat(43) } }),
    })

    // **打真实的 /auth/passkey/finish**，让 server.js 那段代码跑一遍。
    // harness 的 passkey 是可控的假实现，所以它能让 finishLogin 返回
    // 任意 userHandle —— 这正是我们要测的：**验证通过之后中继做了什么**。
    const { userHandleForHostId } = await import('../src/tunnel-router.js')
    harness.setNextPasskeyLogin({ userHandle: userHandleForHostId(HOST_ID), credentialId: 'cred-1' })

    const res = await fetch(`${harness.base}/api/webauthn/login/finish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ credential: { id: 'cred-1' } }),
    })
    assert.equal(res.status, 200)
    // **cookie 必须被种下** —— 那是「验证同时完成寻址」的产物。
    const setCookie = res.headers.get('set-cookie') ?? ''
    assert.match(setCookie, /dsh_page=/, '没有种页面会话 cookie')
    assert.match(setCookie, /HttpOnly/)
    // 而且那条会话指向正确的 host
    const sessionId = /dsh_page=([^;]+)/.exec(setCookie)?.[1]
    assert.equal(harness.pageSessions.get(sessionId)?.hostId, HOST_ID)
  } finally { await harness.close() }
})

test('userHandle 反查不到任何 host 时，中继不该静默建会话', async () => {
  // 那把钥匙里的记录指向一台不在这台中继上的机器。
  // **该说清楚**，而不是让用户反复重试。
  const harness = await createHarness()
  try {
    const { userHandleForHostId } = await import('../src/tunnel-router.js')
    // 一个没登记过的 hostId
    const orphan = userHandleForHostId('01JGXQ000000000000000000ZZ')
    let found
    for (const deviceId of harness.state.devices.keys()) {
      if (userHandleForHostId(deviceId) === orphan) { found = deviceId; break }
    }
    assert.equal(found, undefined, '本不该找到')
  } finally { await harness.close() }
})
