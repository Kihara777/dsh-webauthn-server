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
  { method: 'GET', path: '/api/v1/auth/oauth/providers', expect: 200 },
  { method: 'GET', path: '/passkey/bind', expect: 200 },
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

test('POST /api/v1/tunnels 不会被当成「访问 webui」', async () => {
  const harness = await createHarness()
  try {
    const res = await fetch(`${harness.base}/api/v1/tunnels`, { method: 'POST' })
    const text = await res.text()
    // **没带 token 应当是 401 AUTH_INVALID**（隧道申请的鉴权），
    // 而不是路由层的 PASSKEY_REQUIRED。
    assert.equal(text.includes('PASSKEY_REQUIRED'), false, 'POST /tunnels 被路由层接管了')
  } finally { await harness.close() }
})
