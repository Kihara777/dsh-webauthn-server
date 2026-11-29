#!/usr/bin/env node
/**
 * 本地验证「连接中继」：**host 自己把机器登记到真中继上**。
 *
 * ## 它验的是哪一段
 *
 *     账号 token（passkey 登录拿到的）
 *         ↓ POST /api/v1/devices/register-grant
 *     中继回 userHandle
 *         ↓ POST /api/v1/devices/register
 *     中继回设备 token
 *         ↓
 *     **deviceToken 落进凭据库 → dialer 会自己去拨号**
 *
 * ## 账号 token 是造的，不是真碰钥匙
 *
 * 真 passkey 需要真人碰钥匙，脚本做不到。所以这里走的是中继的
 * passkey 注册/登录路径 —— 凭据是脚本自己生成的。
 * **验的是「登记」那一段，不是「WebAuthn 签名」那一段**（后者已单独测过）。
 *
 * 用法：node scripts/e2e-connect.mjs
 */
import { createRelayServer } from '../src/server.js'
import { TunnelRegistry } from '../src/tunnel-registry.js'
import { TunnelTokens } from '../src/tunnel-tokens.js'
import { PageSessions, createTunnelRouter, userHandleForHostId } from '../src/tunnel-router.js'
import { attachTunnelRoutes } from '../src/tunnel-routes.js'
import { PasskeyService } from '../src/passkey.js'

const HOST_ID = '01JGXQ000000000000000000C1'
const log = (m, d) => console.log(`[connect] ${m}`, d ?? '')

async function main() {
  const registry = new TunnelRegistry()
  const tokens = new TunnelTokens()
  const sessions = new PageSessions()
  const devices = new Map()
  const accountTokens = new Map()

  // **真的 PasskeyService**，挂在中继上。
  const passkey = new PasskeyService({ rpID: 'localhost', origin: 'http://127.0.0.1' })

  let router
  let routes
  const http = createRelayServer({
    login: async () => ({ ok: false, code: 'NOOP' }),
    passkey,
    register: async (body) => {
      devices.set(body.device.deviceId, body.device)
      return { ok: true, tokens: { accessToken: `dev-${body.device.deviceId}`, refreshToken: 'r' } }
    },
    deviceRegisterGrant: (accountToken) => {
      const record = accountTokens.get(accountToken)
      if (record === undefined) return { ok: false, code: 'AUTH_INVALID', status: 401 }
      if (typeof record.credentialId !== 'string') {
        return { ok: false, code: 'CREDENTIAL_REQUIRED', status: 403 }
      }
      const userHandle = passkey.userHandleForCredential(record.credentialId)
      if (userHandle === undefined) return { ok: false, code: 'NO_HOST_FOR_CREDENTIAL', status: 404 }
      return { ok: true, userHandle }
    },
    tunnelCreate: (req, res) => {
      const json = (r, s, b) => { r.writeHead(s, { 'content-type': 'application/json' }); r.end(JSON.stringify(b)) }
      return routes.handleCreate(req, res, json)
    },
    tunnelRouter: (req, res) => router(req, res),
    deviceLookup: () => undefined,
  })
  await new Promise((r) => http.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${http.address().port}`
  router = createTunnelRouter({ sessions, registry })
  routes = attachTunnelRoutes(http, {
    authenticateAccessToken: (t) => (devices.get(t.slice(4)) === undefined ? undefined : { deviceId: t.slice(4), role: 'host' }),
    registry, tokens, publicOrigin: base,
    userHandleFor: (hostId) => userHandleForHostId(hostId),
    log,
  })
  log('中继已起', { base })

  // ① 造一条凭据 —— 模拟「用户已经绑过钥匙」
  const credentialId = 'cred-' + Math.random().toString(36).slice(2, 10)
  passkey.credentials.set(credentialId, {
    id: credentialId,
    publicKey: 'x', counter: 0,
    userHandle: userHandleForHostId(HOST_ID),
    transports: [],
  })
  const accountToken = 'acct-' + Math.random().toString(36).slice(2, 10)
  accountTokens.set(accountToken, { account: 'passkey:uh', credentialId })
  log('已造凭据与账号 token')

  // ② register-grant
  const grantRes = await fetch(`${base}/api/v1/devices/register-grant`, {
    method: 'POST', headers: { authorization: `Bearer ${accountToken}` },
  })
  const grant = await grantRes.json()
  log('register-grant →', { status: grantRes.status, userHandle: grant.userHandle })
  if (!grantRes.ok) throw new Error(`grant 失败：${JSON.stringify(grant)}`)
  // **中继不交出 hostId** —— 它算不出来，也不该算。
  if (grant.hostId !== undefined) throw new Error('中继交出了 hostId —— 那违反了零存储')
  if (grant.userHandle !== userHandleForHostId(HOST_ID)) throw new Error('userHandle 对不上')

  // ③ register
  const regRes = await fetch(`${base}/api/v1/devices/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${accountToken}` },
    body: JSON.stringify({
      v: 1,
      device: { deviceId: HOST_ID, name: 'local-dsh', role: 'host', platform: 'linux', identityKey: 'K'.repeat(43) },
      credentialId,
    }),
  })
  const regTokens = await regRes.json()
  log('register →', { status: regRes.status, hasToken: typeof regTokens.accessToken === 'string' })
  if (!regRes.ok) throw new Error(`register 失败：${JSON.stringify(regTokens)}`)

  // ④ 用设备 token 申请隧道 —— 这一步证明「登记产出的东西**真的能用**」
  const tunRes = await fetch(`${base}/api/v1/tunnels`, {
    method: 'POST', headers: { authorization: `Bearer ${regTokens.accessToken}` },
  })
  const tunnel = await tunRes.json()
  log('隧道申请 →', { status: tunRes.status, hasToken: typeof tunnel.token === 'string' })
  if (!tunRes.ok) throw new Error(`申请隧道失败：${JSON.stringify(tunnel)}`)

  log('✔ 连接中继整条链通了：账号 token → userHandle → 设备 token → 隧道凭证')
  http.close()
}

main().catch((error) => {
  console.error('[connect] 失败:', error?.message ?? error)
  process.exit(1)
})
