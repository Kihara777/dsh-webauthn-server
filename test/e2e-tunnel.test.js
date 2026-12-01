/**
 * 端到端：**四块串起来真的转发一次 HTTP**。
 *
 *     真中继 ── 真 host 拨号（用 vendor 的 Connection）── 真 dsh 目标（本地假服务器）
 *        ▲
 *     真 HTTP 请求
 *
 * ## 为什么必须单独测
 *
 * 申请、拨号、路由、转发四块各自都过了，但它们**从来没串起来过**。
 * 而这四块之间的接口是我自己设计的 —— 每一处「我以为它长这样」
 * 都可能与隔壁那块不一样。刚才那条 Noise 端到端就是这么发现四处错的。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { createRelayServer } from '../src/server.js'
import { TunnelRegistry } from '../src/tunnel-registry.js'
import { TunnelTokens } from '../src/tunnel-tokens.js'
import { PageSessions, createTunnelRouter } from '../src/tunnel-router.js'
import { attachTunnelRoutes } from '../src/tunnel-routes.js'
import { Connection } from '../vendor/hostc/dist/index.js'

const HOST_ID = '01JGXQ000000000000000000E1'
const HOST_TOKEN = 'e2e-host-token'
const USER_HANDLE = createHash('sha256').update(HOST_ID).digest().subarray(0, 16).toString('base64url')

/** 假的「本地 dsh」—— 只回一个固定页面。 */
async function fakeDsh() {
  const seen = []
  const server = createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, cookie: req.headers.cookie })
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('hello from fake dsh')
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { server, seen, url: new URL(`http://127.0.0.1:${server.address().port}/`) }
}

/** 起来中继，接上隧道那三块。 */
async function relay() {
  const registry = new TunnelRegistry()
  const tokens = new TunnelTokens()
  const sessions = new PageSessions()
  const devices = new Map([[HOST_TOKEN, { deviceId: HOST_ID, role: 'host' }]])

  let routes
  const http = createRelayServer({
    login: async () => ({ ok: false, code: 'NOOP' }),
    tunnelCreate: (req, res) => {
      const json = (r, status, body) => { r.writeHead(status, { 'content-type': 'application/json' }); r.end(JSON.stringify(body)) }
      return routes.handleCreate(req, res, json)
    },
    tunnelRouter: (req, res) => router(req, res),
    deviceLookup: () => undefined,
  })
  let router
  await new Promise((r) => http.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${http.address().port}`
  router = createTunnelRouter({ sessions, registry })
  routes = attachTunnelRoutes(http, {
    authenticateAccessToken: (t) => devices.get(t),
    registry, tokens, publicOrigin: base,
    userHandleFor: (hostId) => (hostId === HOST_ID ? USER_HANDLE : undefined),
  })
  return { http, base, sessions, registry }
}

let dshTarget
let relayCtx

before(async () => {
  dshTarget = await fakeDsh()
  relayCtx = await relay()
})

after(async () => {
  dshTarget?.server.close()
  relayCtx?.http.close()
})

test('申请 → 拨号 → 带 cookie 的请求被转发到 host 那边', async () => {
  const { base, sessions } = relayCtx

  // ① host 用长期 token 申请一条隧道
  const created = await (await fetch(`${base}/api/webauthn/tunnels`, {
    method: 'POST', headers: { authorization: `Bearer ${HOST_TOKEN}` },
  })).json()
  assert.ok(created.token, '没拿到凭证')

  // ② host 用它拨号 —— **用 vendor 的 Connection，与真 host 走同一条代码**
  const conn = await Connection.open({
    tunnel: { id: created.id, url: created.url, connectUrl: created.connectUrl, token: created.token },
    target: dshTarget.url,
    // 最小版本：不放行判断 —— 端到端测的是「能不能到」，不是策略。
    authorize: (request) => request,
    stripResponseHeaders: (headers) => headers,
    onRequest: () => {},
  })

  // 等一下让 attach 落定（open 之后 registry 才会有条目）
  await new Promise((r) => setTimeout(r, 100))

  try {
    // ③ 浏览器那边：先有页面会话（真实流程里由 passkey 验证种下）
    const { cookie } = sessions.create({ hostId: HOST_ID })
    const res = await fetch(`${base}/api/sessions`, {
      headers: { cookie: cookie.split(';')[0] },
    })
    assert.equal(res.status, 200)
    // **这一句就是全部的证据**：响应确实来自那台「host 背后的 dsh」。
    assert.equal(await res.text(), 'hello from fake dsh')

    // ④ 而且 host 那边**真的收到了这条请求**
    assert.equal(dshTarget.seen.length, 1)
    assert.equal(dshTarget.seen[0].url, '/api/sessions')
  } finally {
    conn.close(1000, 'test done')
    // **等它真的从登记表里消失**：close 是异步的，而下面那条测试的前提
    // 恰恰是「没有隧道」。不等的话它偶尔会拿到上一条留下的活连接。
    for (let i = 0; i < 50 && relayCtx.registry.size > 0; i++) {
      await new Promise((r) => setTimeout(r, 10))
    }
    assert.equal(relayCtx.registry.size, 0, '隧道没有在 500ms 内从登记表消失')
  }
})

test('host 没拨号时，带 cookie 的请求是 502 HOST_OFFLINE', async () => {
  const { base, sessions } = relayCtx
  const { cookie } = sessions.create({ hostId: HOST_ID })
  const res = await fetch(`${base}/api/sessions`, { headers: { cookie: cookie.split(';')[0] } })
  assert.equal(res.status, 502)
  assert.match(await res.text(), /HOST_OFFLINE/)
})
