/**
 * 入口。
 *
 * 这一版**故意**只有一个内存里的登录实现（固定账号 + 密码），
 * 目的是回答一个问题：
 *
 *     **原版 Host 插件会不会认我们的 provider 表？**
 *
 * 它的存在意义不是「能用」——固定密码显然不能用。它是**判据的载体**：
 * 跑起来、把 dsh 的 serverUrl 指过来、看 `[ds-harness-remote]` 的日志
 * 是从 `serverConfigured: false` 变成「连上了但没登录」。
 *
 * 那一行日志出现，就证明地基成立；之后才值得往上砌 passkey。
 */
import { createRelayServer } from './server.js'
import { Gateway } from './gateway.js'

const PORT = Number(process.env.PORT ?? 8899)
const ACCOUNT = process.env.PROBE_ACCOUNT ?? 'probe@local.test'
const PASSWORD = process.env.PROBE_PASSWORD ?? 'probe-only-local-2026'

/** 内存里的 session 表。**重启即失效**——探测用，不落盘。 */
const tokens = new Map()

async function login(body) {
  const account = typeof body?.email === 'string' ? body.email.trim() : ''
  const password = typeof body?.password === 'string' ? body.password : ''
  if (!account || !password) return { ok: false, code: 'INVALID_MESSAGE', status: 400 }
  if (account !== ACCOUNT || password !== PASSWORD) {
    // **不要在错误里区分「账号不存在」与「密码错」**——
    // 那是一个账号枚举口子，而自托管实例的账号名往往就是邮箱。
    return { ok: false, code: 'AUTH_INVALID', status: 401 }
  }
  const token = crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '')
  const expiresAt = Date.now() + 7 * 24 * 3600 * 1000
  tokens.set(token, { account, expiresAt })
  return { ok: true, account, token, expiresAt, displayName: account }
}

/** 设备表。**内存**，重启即失效 —— 探测阶段，不落盘。 */
const devices = new Map()
/** accessToken → { deviceId, role }。网关握手时查这张表。 */
const accessTokens = new Map()

function token(length = 32) {
  // 16..MAX 的 UTF-8 串；用 hex 保证字符集安全，长度可控。
  let out = ''
  while (out.length < length) out += crypto.randomUUID().replace(/-/g, '')
  return out.slice(0, length)
}

async function register(body) {
  const device = body?.device
  if (!device || typeof device.deviceId !== 'string') {
    return { ok: false, code: 'INVALID_MESSAGE', status: 400 }
  }
  // deviceId 的格式由 schema 管（ULID 或 UUID）；这里只挡住空的。
  const now = Date.now()
  const tokens = {
    accessToken: token(32),
    accessTokenExpiresAt: now + 3600 * 1000,
    refreshToken: token(32),
    refreshTokenExpiresAt: now + 30 * 24 * 3600 * 1000,
  }
  devices.set(device.deviceId, { ...device, registeredAt: now })
  // **网关靠这张表认人**：hello 里带的 accessToken 要能查回设备。
  // 真实实现里它该和 refreshToken 一起持久化；探测阶段留内存。
  // **identityKey 要一起存**：`connect.incoming` 的 `clientIdentityKey` 必填，
  // 而中继拿不到别的来源 —— hello 的 schema 会把它剥掉（实测）。
  // 上游也是这么做的：`this.store.get(peer.id).descriptor.identityKey`。
  accessTokens.set(tokens.accessToken, {
    deviceId: device.deviceId,
    role: device.role,
    identityKey: device.identityKey,
  })
  return { ok: true, tokens }
}

const server = createRelayServer({
  login,
  register,
  log: (message, detail) => console.log(`[relay] ${message}`, detail ?? ''),
})

// 网关挂在同一个 HTTP server 上 —— 客户端连的是 `ws://host:port/`，
// 与 REST 端点同源同端口。**分成两个端口会让客户端连不上**（它只认一个 baseUrl）。
const gateway = new Gateway({
  httpServer: server,
  // accessToken → 设备记录。**这就是登录与网关之间的那条缝**：
  // REST 侧登录 + 登记产出的 token，WS 侧 hello 时拿回来查。
  authenticateAccessToken: (token) => accessTokens.get(token),
  log: (message, detail) => console.log(`[gateway] ${message}`, detail ?? ''),
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[relay] listening on http://127.0.0.1:${PORT}`)
  console.log(`[relay]   GET  /api/v1/auth/oauth/providers`)
  console.log(`[relay]   POST /api/v1/auth/login`)
  console.log(`[relay]   GET  /health`)
  console.log(`[relay]   WS   /            （hello / enc / ping）`)
})
