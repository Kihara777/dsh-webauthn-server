/**
 * 隧道端点：申请与拨号。
 *
 * 这一层接的是真 HTTP/WS —— 所以用真服务器、真 WebSocket，只把
 * 上游 host 那边的行为用一个假 socket 代替。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import WebSocket from 'ws'
import { attachTunnelRoutes } from '../../src/tunnel-routes.js'
import { TunnelRegistry } from '../../src/tunnel-registry.js'
import { TunnelTokens } from '../../src/tunnel-tokens.js'

// 端口在 listen 之后才知道，所以 origin 也是那时才算。
const HOST_ID = 'host-1'
const USER_HANDLE = 'UH-1'

async function harness() {
  const registry = new TunnelRegistry()
  const tokens = new TunnelTokens()
  const devices = new Map([[ 'tok-host', { deviceId: HOST_ID, role: 'host' } ], [ 'tok-client', { deviceId: 'c1', role: 'client' } ]])
  const http = createServer(async (req, res) => {
    const json = (r, status, body) => { r.writeHead(status, { 'content-type': 'application/json' }); r.end(JSON.stringify(body)) }
    if (req.method === 'POST' && req.url === '/api/webauthn/tunnels') {
      return routes.handleCreate(req, res, json)
    }
    json(res, 404, { error: { code: 'NOT_FOUND' } })
  })
  // **先 listen 再建路由**：publicOrigin 里要有真实端口，
  // 否则返回的 connectUrl 指着 :0（连不上）。
  await new Promise((r) => http.listen(0, '127.0.0.1', r))
  const { port } = http.address()
  const origin = `http://127.0.0.1:${port}`
  const routes = attachTunnelRoutes(http, {
    authenticateAccessToken: (t) => devices.get(t),
    registry, tokens,
    publicOrigin: origin,
    userHandleFor: (hostId) => (hostId === HOST_ID ? USER_HANDLE : undefined),
  })
  return { http, routes, registry, tokens, base: origin, port, origin }
}

async function create(base, token) {
  return fetch(`${base}/api/webauthn/tunnels`, {
    method: 'POST',
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
  })
}

test('host 申请隧道 → 拿到四个字段', async () => {
  const h = await harness()
  try {
    const res = await create(h.base, 'tok-host')
    assert.equal(res.status, 200)
    const body = await res.json()
    for (const key of ['id', 'url', 'connectUrl', 'token']) {
      assert.equal(typeof body[key], 'string', `${key} 缺失`)
    }
    // **url 是固定值** —— 我们没有子域名。
    assert.equal(body.url, h.origin)
    assert.match(body.token, /^[A-Za-z0-9_-]{43}$/)
  } finally { h.http.close() }
})

test('没带 token → 401', async () => {
  const h = await harness()
  try {
    assert.equal((await create(h.base)).status, 401)
    assert.equal((await create(h.base, 'bogus')).status, 401)
  } finally { h.http.close() }
})

test('**client 不能开隧道** —— 它是消费方，不是提供方', async () => {
  const h = await harness()
  try {
    assert.equal((await create(h.base, 'tok-client')).status, 403)
  } finally { h.http.close() }
})

test('拿凭证拨号 → 登记进字典', async () => {
  const h = await harness()
  try {
    const body = await (await create(h.base, 'tok-host')).json()
    const ws = new WebSocket(`${body.connectUrl}`.replace('http', 'ws'), {
      headers: { authorization: `Bearer ${body.token}` },
    })
    await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject) })
    // **等一个 tick**：attach 在 upgrade 回调里做，open 时可能还没跑完。
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(h.registry.get(USER_HANDLE)?.hostId, HOST_ID)
    ws.close()
    await new Promise((r) => setTimeout(r, 50))
    // 断开之后要从字典里消失 —— 否则表会漏。
    assert.equal(h.registry.get(USER_HANDLE), undefined)
  } finally { h.http.close() }
})

test('凭证不能用第二次', async () => {
  const h = await harness()
  try {
    const body = await (await create(h.base, 'tok-host')).json()
    const url = body.connectUrl
    const first = new WebSocket(url, { headers: { authorization: `Bearer ${body.token}` } })
    await new Promise((r) => first.on('open', r))
    first.close()

    const second = new WebSocket(url, { headers: { authorization: `Bearer ${body.token}` } })
    const code = await new Promise((r) => second.on('close', (c) => r(c)))
    // **1008 = policy violation** —— 客户端能据此区分「凭证不对」与「网络断了」。
    assert.equal(code, 1008)
  } finally { h.http.close() }
})

test('用 A 的凭证拨 B 的隧道 → 拒绝', async () => {
  const h = await harness()
  try {
    const a = await (await create(h.base, 'tok-host')).json()
    const b = await (await create(h.base, 'tok-host')).json()
    // 拿 a 的 token，拨 b 的 id
    const url = b.connectUrl
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${a.token}` } })
    const code = await new Promise((r) => ws.on('close', (c) => r(c)))
    assert.equal(code, 1008)
    assert.equal(h.registry.get(USER_HANDLE), undefined)
  } finally { h.http.close() }
})

test('没带凭证拨号 → 1008', async () => {
  const h = await harness()
  try {
    const body = await (await create(h.base, 'tok-host')).json()
    const ws = new WebSocket(body.connectUrl)
    const code = await new Promise((r) => ws.on('close', (c) => r(c)))
    assert.equal(code, 1008)
  } finally { h.http.close() }
})
