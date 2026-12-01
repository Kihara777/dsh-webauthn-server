/**
 * 把**原版客户端**的校验规则抄下来，用来验我们的响应。
 *
 * 这份测试的价值在于：它是**从客户端代码逐行抄的**，不是我认为对的规则。
 * 来源：`packages/plugin/src/server-api.ts` 的 `oauthProviders()`
 * （本机对应 `dist/index.js` 里 `async oauthProviders()` 那一段）。
 *
 *      id            /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/，且不能重复
 *      displayName   非空字符串、≤128 字符、无控制字符
 *      startUrl      /^\/api\/v1\/auth\/[^\s\\#]*$/，且不含 `.` `..` `%` 段
 *      qrStartUrl    同上（可选）
 *      capabilities.devicePairing === 'dsh-pairing-v1'
 *                    → 客户端自己追加 provider id `dsh-go-pairing-v1`
 *
 * **404 与坏响应的区别很重要**：404 会让客户端退回 zhihu/github 两条
 * legacy 路径（那两条我们没实现，于是「一个 provider 都没有」）；
 * 而 500 / 坏 JSON 会让它**直接抛**，整个登录界面废掉。
 * 所以「provider 表返回 404」和「返回错」是两种失败，要分开测。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRelayServer } from '../src/server.js'

const TERMINAL_CONTROL = /[\u0000-\u001f\u007f-\u009f]/

/**
 * providers 入口路径的校验。
 *
 * ## 它曾经是「逐行抄自 dsh-go 客户端」
 *
 * 而 2026-12-01 她定了：**不再让 dsh-go 连我们的中继。**
 * 三端（host / server / client）都是我们的，所以那条从别人那里抄来的
 * 路径约束**不再是我们的约束** —— 留一份统一的 /api/webauthn/ 更好维护。
 *
 * 这里现在检查的是**我们自己的**规矩：
 *     · 必须是 /api/webauthn/ 下的路径
 *     · 不许有空白、反斜杠、`#`
 *     · 不许有 `.` / `..` / `%`
 */
function isOAuthEntryPath(value) {
  return typeof value === 'string'
    && /^\/api\/webauthn\/[^\s\\#]*$/.test(value)
    && !TERMINAL_CONTROL.test(value)
    && !value.split('?')[0].split('/').some((s) => s === '.' || s === '..' || /%/.test(s))
}

/**
 * 逐行抄自客户端 `oauthProviders()` 的校验段。
 * 返回**客户端最终会得到的 provider 列表**（含它自己追加的那条）。
 */
function parseAsClient(body) {
  const value = body
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('OAuth providers: not a record')
  }
  if (!Array.isArray(value.items)) throw new Error('invalid oauth providers')
  const ids = new Set()
  const providers = value.items.map((item) => {
    if (typeof item !== 'object' || item === null) throw new Error('provider: not a record')
    if (typeof item.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(item.id)) {
      throw new Error(`provider id rejected: ${item.id}`)
    }
    if (ids.has(item.id)) throw new Error(`duplicate provider id: ${item.id}`)
    if (typeof item.displayName !== 'string' || !item.displayName.trim()) {
      throw new Error(`displayName rejected: ${item.id}`)
    }
    if (item.displayName.length > 128) throw new Error(`displayName too long: ${item.id}`)
    if (!isOAuthEntryPath(item.startUrl)) throw new Error(`startUrl rejected: ${item.startUrl}`)
    if (item.qrStartUrl != null && !isOAuthEntryPath(item.qrStartUrl)) {
      throw new Error(`qrStartUrl rejected: ${item.qrStartUrl}`)
    }
    ids.add(item.id)
    return { id: item.id, displayName: item.displayName, startUrl: item.startUrl }
  })
  const caps = value.capabilities
  if (caps && typeof caps === 'object' && caps.devicePairing === 'dsh-pairing-v1') {
    providers.push({ id: 'dsh-go-pairing-v1', devicePairing: true })
  }
  return providers
}

async function withServer(fn) {
  const server = createRelayServer({ login: async () => ({ ok: false, code: 'NOOP' }) })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    return await fn(base)
  } finally {
    await new Promise((r) => server.close(r))
  }
}

test('providers 响应能通过客户端逐行校验', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/webauthn/providers`)
    assert.equal(res.status, 200, '必须是 200——404 会让客户端走 legacy 降级，等于没有 provider')
    const body = await res.json()
    const providers = parseAsClient(body)
    assert.ok(providers.some((p) => p.id === 'passkey'), 'passkey 必须出现')
  })
})

test('声明 devicePairing 后，客户端会自己追加配对入口', async () => {
  await withServer(async (base) => {
    const body = await (await fetch(`${base}/api/webauthn/providers`)).json()
    const providers = parseAsClient(body)
    const pairing = providers.find((p) => p.id === 'dsh-go-pairing-v1')
    assert.ok(pairing, '上游最小版缺的就是这个能力')
    assert.equal(pairing.devicePairing, true)
  })
})

test('不带 capabilities 时客户端不会追加配对——证明是我们声明出来的', async () => {
  // 反例：如果客户端无论如何都追加，上面那个断言就毫无意义。
  const withoutCaps = { items: [{ id: 'passkey', displayName: '安全密钥', startUrl: '/api/webauthn/login/page' }] }
  const providers = parseAsClient(withoutCaps)
  assert.equal(providers.find((p) => p.id === 'dsh-go-pairing-v1'), undefined)
})

test('登录产物字段与客户端期望一致', async () => {
  const server = createRelayServer({
    login: async () => ({ ok: true, account: 'key:abc', token: 'tok', expiresAt: Date.now() + 1000 }),
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const res = await fetch(`${base}/api/webauthn/login/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'x', password: 'y' }),
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    // server-api.ts:19 —— account 是不透明字符串，客户端只做相等比较。
    assert.equal(typeof body.account, 'string')
    assert.equal(typeof body.token, 'string')
    assert.equal(typeof body.expiresAt, 'number')
    assert.ok(body.expiresAt > Date.now())
  } finally {
    await new Promise((r) => server.close(r))
  }
})

test('登录失败返回 401，不是 200 + 空字段', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/webauthn/login/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'x', password: 'y' }),
    })
    assert.equal(res.status, 401)
  })
})

test('中继没有的端点不会假装成功（200 空响应是最糟的）', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/webauthn/devices`)
    // **这个 harness 没接隧道路由**（只传了 login），所以走到的是 404 兜底。
    // 接了路由之后同一条路径会变成 401 —— 两种都不是 200，而以这个测试
    // 关心的事（不假装成功）来看，两者都满足。
    assert.equal(res.status, 404)
    const body = await res.json()
    assert.equal(body.error.code, 'NOT_IMPLEMENTED')
  })
})
