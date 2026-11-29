#!/usr/bin/env node
/**
 * 本地端到端：**真 dsh + 我们的中继 + host 拨号 + 假 passkey**，用真 HTTP 走一遍。
 *
 * 与 `test/e2e-tunnel.test.js` 的区别：那边用假目标服务器，这边**打真的 dsh**。
 * 所以它会遇到真 dsh 的行为（302 带 token、绝对路径），
 * 而那些正是「假服务器永远测不出来」的东西。
 *
 * 用法：node scripts/e2e-local.mjs          （DSH_URL 可改目标）
 */
import { createRelayServer } from '../src/server.js'
import { TunnelRegistry } from '../src/tunnel-registry.js'
import { TunnelTokens } from '../src/tunnel-tokens.js'
import { PageSessions, createTunnelRouter, userHandleForHostId } from '../src/tunnel-router.js'
import { attachTunnelRoutes } from '../src/tunnel-routes.js'
import { Connection } from '../vendor/hostc/dist/index.js'

const DSH = process.env.DSH_URL ?? 'http://127.0.0.1:8625'
const HOST_ID = '01JGXQ000000000000000000E2'
const HOST_TOKEN = 'e2e-host-token'
const USER_HANDLE = userHandleForHostId(HOST_ID)

const log = (m, d) => console.log(`[e2e] ${m}`, d ?? '')

async function main() {
  const registry = new TunnelRegistry()
  const tokens = new TunnelTokens()
  const sessions = new PageSessions()
  const devices = new Map([[HOST_TOKEN, { deviceId: HOST_ID, role: 'host' }]])

  let router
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
  await new Promise((r) => http.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${http.address().port}`
  router = createTunnelRouter({ sessions, registry })
  routes = attachTunnelRoutes(http, {
    authenticateAccessToken: (t) => devices.get(t),
    registry, tokens, publicOrigin: base,
    userHandleFor: (hostId) => (hostId === HOST_ID ? USER_HANDLE : undefined),
    log,
  })
  log('中继已起', { base, dsh: DSH })

  const created = await (await fetch(`${base}/api/v1/tunnels`, {
    method: 'POST', headers: { authorization: `Bearer ${HOST_TOKEN}` },
  })).json()
  const conn = await Connection.open({
    tunnel: { id: created.id, url: created.url, connectUrl: created.connectUrl, token: created.token },
    target: new URL(DSH),
    authorize: (request) => request,
    stripResponseHeaders: (headers) => headers,
    onRequest: (e) => log('→ dsh', { method: e.method, path: e.path, status: e.status }),
  })
  log('host 已拨号')
  await new Promise((r) => setTimeout(r, 200))

  const { cookie } = sessions.create({ hostId: HOST_ID, credentialId: 'e2e' })
  log('已建页面会话（假 passkey）')

  const res = await fetch(`${base}/`, { headers: { cookie: cookie.split(';')[0] }, redirect: 'manual' })
  log('GET / →', { status: res.status, location: res.headers.get('location') })

  // **跟到底**：真 dsh 是两段式 —— 302 带 token，然后 303 到 `./`。
  // 手动跟（不交给 fetch 的 follow）是为了让每一步都留下证据：
  // 跳转经由隧道走通了，与「最终拿到 200」是两件事。
  let current = res
  let url = `${base}/`
  let hops = 0
  // **自己维护 cookie jar**：dsh 用 303 把 query 里的 token 换成 cookie，
  // 不带着它就走回起点 —— 表现出来的正是我们刚才看到的死循环。
  const jar = new Map([['dsh_page', cookie.split('=')[1].split(';')[0]]])
  while (current.status >= 300 && current.status < 400 && hops < 5) {
    // 收下服务器给的 cookie
    for (const raw of current.headers.getSetCookie?.() ?? []) {
      const [pair] = raw.split(';')
      const [name, ...rest] = pair.split('=')
      jar.set(name.trim(), rest.join('='))
    }
    const location = current.headers.get('location')
    if (location === null) throw new Error('跳转没有 Location')
    url = new URL(location, url).href
    const cookieHeader = [...jar].map(([k, v]) => `${k}=${v}`).join('; ')
    current = await fetch(url, { headers: { cookie: cookieHeader }, redirect: 'manual' })
    hops += 1
    log(`跳转 ${hops} →`, { status: current.status, url: url.replace(base, '') })
  }

  if (current.status !== 200) throw new Error(`跟了 ${hops} 跳之后仍不是 200：${current.status}`)
  const text = await current.text()
  log('最终页面 →', { bytes: text.length })
  // **判据**：拿到的确实是 dsh 的 HTML，不是中继自己的错误页。
  if (!/<html|<!doctype html/i.test(text)) throw new Error('拿到的不是 HTML')
  log('✔ 真 dsh 的页面经由隧道带回来了（含两段跳转）')

  conn.close(1000, 'done')
  http.close()
  log('完成')
}

main().catch((error) => {
  console.error('[e2e] 失败:', error?.message ?? error)
  process.exit(1)
})
