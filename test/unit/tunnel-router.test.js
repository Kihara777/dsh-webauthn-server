/**
 * 路由层：浏览器请求落到哪台 host。
 *
 * 三种失败要分清 —— 它们对用户的含义完全不同：
 *
 *     401 还没做 passkey 验证     → 去登录
 *     502 验证过了但 host 离线     → 等一会儿，或者去把那台机器开机
 *     出会话但隧道实例丢了         → 中继自己的 bug
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createTunnelRouter, PageSessions } from '../../src/tunnel-router.js'
import { TunnelRegistry } from '../../src/tunnel-registry.js'

const HOST_ID = 'host-1'

function fakeRes() {
  const calls = { status: undefined, body: undefined, ended: false }
  const res = new EventEmitter()
  res.headersSent = false
  res.writableEnded = false
  res.writeHead = (status) => { calls.status = status; res.headersSent = true }
  res.write = (chunk) => { calls.body = (calls.body ?? '') + chunk.toString() }
  res.end = (chunk) => { if (chunk) calls.body = (calls.body ?? '') + chunk.toString(); calls.ended = true; res.writableEnded = true }
  res.calls = calls
  return res
}

function fakeReq(cookie) {
  const req = new EventEmitter()
  req.url = '/api/sessions'
  req.method = 'GET'
  req.headers = cookie === undefined ? {} : { cookie }
  return req
}

/** 假隧道：记录被 forward 了几次。 */
function fakeTunnel() {
  return { forwarded: [], forward(req) { this.forwarded.push(req); return Promise.resolve() } }
}

test('没有会话 → 401 PASSKEY_REQUIRED（不是 404）', async () => {
  const sessions = new PageSessions()
  const registry = new TunnelRegistry()
  const route = createTunnelRouter({ sessions, registry })
  const res = fakeRes()
  await route(fakeReq(), res)
  assert.equal(res.calls.status, 401)
  assert.match(res.calls.body, /PASSKEY_REQUIRED/)
})

test('有会话但没有隧道 → 502 HOST_OFFLINE（与 401 是两件事）', async () => {
  const sessions = new PageSessions()
  const registry = new TunnelRegistry()
  const { cookie } = sessions.create({ hostId: HOST_ID })
  const route = createTunnelRouter({ sessions, registry })
  const res = fakeRes()
  await route(fakeReq(cookie.split(';')[0]), res)
  assert.equal(res.calls.status, 502)
  assert.match(res.calls.body, /HOST_OFFLINE/)
})

test('会话 + 隧道都在 → 转发', async () => {
  const sessions = new PageSessions()
  const registry = new TunnelRegistry()
  const { cookie } = sessions.create({ hostId: HOST_ID })
  const tunnel = fakeTunnel()
  // 登记表里的 key 是 userHandle，而会话里也算了一遍 —— 两边必须对得上。
  const session = sessions.get(PageSessions.parseCookie(cookie.split(';')[0]))
  registry.attach(session.userHandle, HOST_ID, {}, tunnel)

  const route = createTunnelRouter({ sessions, registry })
  const res = fakeRes()
  await route(fakeReq(cookie.split(';')[0]), res)
  assert.equal(tunnel.forwarded.length, 1)
  assert.equal(res.calls.status, undefined, '转发时不该自己写状态码')
})

test('过期的会话按没有会话处理', async () => {
  const sessions = new PageSessions({ ttlMs: 1 })
  const registry = new TunnelRegistry()
  const { cookie } = sessions.create({ hostId: HOST_ID })
  const until = Date.now() + 5
  while (Date.now() < until) { /* 等一下 */ }
  const route = createTunnelRouter({ sessions, registry })
  const res = fakeRes()
  await route(fakeReq(cookie.split(';')[0]), res)
  assert.equal(res.calls.status, 401)
})

test('Cookie 头里混着别的 cookie 也能取出会话', async () => {
  const sessions = new PageSessions()
  const registry = new TunnelRegistry()
  const { cookie } = sessions.create({ hostId: HOST_ID })
  const own = cookie.split(';')[0]
  const route = createTunnelRouter({ sessions, registry })
  const res = fakeRes()
  await route(fakeReq(`a=1; ${own}; b=2`), res)
  // 取到了会话（所以是 502 而不是 401）
  assert.equal(res.calls.status, 502)
})

test('Set-Cookie 带 HttpOnly / Secure / SameSite=Lax', () => {
  const sessions = new PageSessions()
  const { cookie } = sessions.create({ hostId: HOST_ID })
  // **HttpOnly**：XSS 拿不走。**Secure**：只走 https。
  assert.match(cookie, /HttpOnly/)
  assert.match(cookie, /Secure/)
  assert.match(cookie, /SameSite=Lax/)
  assert.match(cookie, /Path=\//)
})

test('revoke 一台 host 时作废它的所有会话', () => {
  const sessions = new PageSessions()
  sessions.create({ hostId: HOST_ID })
  sessions.create({ hostId: HOST_ID })
  sessions.create({ hostId: 'other' })
  assert.equal(sessions.destroyForHost(HOST_ID), 2)
  assert.equal(sessions.size, 1)
})

test('userHandle 的算法与 dsh-passkey 那边一致', async () => {
  // 两处各写一遍一定会漂 —— 所以有一条测试盯着。
  const { userHandleForHostId } = await import('../../src/tunnel-router.js')
  const plugin = await import('../../../dsh-passkey/src/host-id.js').catch(() => undefined)
  if (plugin === undefined) return // 那边不在同一台机器上时跳过（CI 里应当在场）
  for (const hostId of [HOST_ID, '01JGXQ000000000000000000AA', 'x']) {
    assert.equal(userHandleForHostId(hostId), plugin.userHandleForHostId(hostId), hostId)
  }
})
