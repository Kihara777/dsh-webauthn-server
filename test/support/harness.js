/**
 * 集成测试脚手架 —— 把服务器**在自己的进程里**起起来，跑完自己关。
 *
 * ## 为什么不用 `systemd` 那个常驻探针
 *
 * 之前的探针跑在 `systemd-run` 上，测试要靠「服务先生起来」这个前提。
 * 那有三个问题：
 *
 *   ① 测试跑之前要先 `systemctl restart`，否则测的是**旧代码**
 *   ② 并行跑多个测试文件时会抢同一个端口
 *   ③ 状态跨测试泄漏 —— 上一个测试登记的设备还在表里
 *
 * 所以每个测试文件自己 `createHarness()`：随机端口、独立内存状态、
 * 结束时关掉。**它们是集成测试，但不共享环境。**
 *
 * ## 为什么不是「单元测试」
 *
 * 这些测试跨越 HTTP 与 WebSocket 两层、经协议包编解码、验证状态机行为 ——
 * 那是集成。真正的单元测试在 `unit/` 里，只测纯函数（令牌、状态迁移表）。
 */
import { createRelayServer } from '../../src/server.js'
import { Gateway } from '../../src/gateway.js'
import { AccountTokens, ActiveCredentials } from '../../src/account-tokens.js'
import { HostCredentialStore } from '../../src/host-credentials.js'
import { AdminApi } from '../../src/admin-api.js'
import { BindApi } from '../../src/bind-api.js'
import { BindingSessions } from '../../src/binding-sessions.js'
import { renderAdminPage } from '../../src/admin-page.js'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join as joinPath } from 'node:path'
import { PasskeyService } from '../../src/passkey.js'
import { randomBytes } from 'node:crypto'

/**
 * 起一个用完即弃的中继实例。
 *
 * @param {object} [options]
 * @param {number} [options.helloTimeoutMs] 覆盖首帧超时（测超时行为时用短的）
 * @returns {Promise<{ base: string, ws: string, close: () => Promise<void>, state: object }>}
 */
export async function createHarness(options = {}) {
  /** 内存态 —— **每个实例独立**，这是隔离的关键。 */
  const state = {
    accessTokens: new Map(),
    devices: new Map(),
    /** 记录所有被登记过的设备，用来断言重复登记、并发登记。 */
    registrations: [],
  }

  const token = (n = 32) => randomBytes(n).toString('hex').slice(0, n)

  /**
   * harness 自己的登录。
   *
   * **它刻意绕过 PROBE_* 开关**：其余一百多项测试都靠它拿 token，
   * 而那条开关存在的理由是「生产不该有密码登录」—— 测试环境当然要开。
   *
   * 而「开关关掉会怎样」由 `admin-http.test.js` 里那条单独测
   * （它走 main.js 的 login，不走这里）。
   */
  const login = async (body) => {
    const account = typeof body?.email === 'string' ? body.email.trim() : ''
    const password = typeof body?.password === 'string' ? body.password : ''
    if (!account || !password) return { ok: false, code: 'INVALID_MESSAGE', status: 400 }
    if (account !== 'probe@local.test' || password !== 'probe-only-local-2026') {
      return { ok: false, code: 'AUTH_INVALID', status: 401 }
    }
    const t = token(48)
    const expiresAt = Date.now() + 7 * 24 * 3600_000
    state.accessTokens.set(t, { kind: 'account', account, expiresAt })
    return { ok: true, account, token: t, expiresAt, displayName: account }
  }

  // **会话持久化**：与 main.js 同形状，好让测试验到真实的接线。
  const { RelaySessions } = await import('../../src/relay-sessions.js')
  const harnessSessions = new RelaySessions({
    persistent: (options.serverCapabilities ?? []).length > 0,
    // 假后端：只要写了就记下来
    backend: (options.serverCapabilities ?? []).length > 0 ? {
      writes: [],
      async set(k, v) { this.writes.push(k) },
      async get() { return undefined },
      async del() {},
    } : undefined,
  })

  const register = async (body) => {
    const device = body?.device
    if (!device || typeof device.deviceId !== 'string') {
      return { ok: false, code: 'INVALID_MESSAGE', status: 400 }
    }
    const now = Date.now()
    const tokens = {
      accessToken: token(32),
      accessTokenExpiresAt: now + 3600_000,
      refreshToken: token(32),
      refreshTokenExpiresAt: now + 30 * 24 * 3600_000,
    }
    state.devices.set(device.deviceId, { ...device, registeredAt: now })
    state.registrations.push(device.deviceId)
    // **credentialId 从请求体来** —— 集成测试里由调用方塞进 device 之外。
    const credentialId = body?.credentialId
    state.accessTokens.set(tokens.accessToken, {
      kind: 'device',
      deviceId: device.deviceId,
      role: device.role,
      identityKey: device.identityKey,
      ...(credentialId === undefined ? {} : { credentialId }),
    })
    // **会话持久化：与 main.js 同形状** —— 好让测试验到真实的接线。
    const issued = await harnessSessions.issue({
      token: tokens.accessToken,
      deviceId: device.deviceId,
      identityKey: device.identityKey,
      remember: body?.remember === true,
    })
    return { ok: true, tokens, sessionPersisted: issued.persisted }
  }

  // WebAuthn：rpID 是**纯域名**，origin 是**完整 origin**（含端口）。
  // 测试里用一个固定的 localhost 端口无关的组合 —— 真正的 origin 校验
  // 要靠 `test/passkey.test.js` 里的假响应来验，那部分不需要浏览器。
  const realPasskey = options.passkey === false ? undefined : new PasskeyService({
    rpID: options.rpID ?? 'localhost',
    origin: options.origin ?? 'http://localhost',
  })

  /**
   * **可注入一次登录结果的包装**。
   *
   * 真实 WebAuthn 签名校验在 dsh-passkey 那边已单独测过；这里要测的是
   * 「中继在验证通过之后做了什么」（种 cookie、反查 host）。
   * 所以只替换 finishLogin，其余方法原样转发。
   */
  let nextPasskeyLogin
  const passkey = realPasskey === undefined ? undefined : {
    beginLogin: (...args) => realPasskey.beginLogin(...args),
    finishLogin: async (...args) => (nextPasskeyLogin ?? realPasskey.finishLogin.bind(realPasskey))(...args),
    beginRegistration: (...args) => realPasskey.beginRegistration(...args),
    finishRegistration: (...args) => realPasskey.finishRegistration(...args),
    get credentialCount() { return realPasskey.credentialCount },
  }

  // **「哪把钥匙正在被用」的运行态** —— 管理界面与断开都靠它。
  const activeCredentials = new ActiveCredentials()
  // 账户令牌表：passkey 登录时记下 credentialId
  const accountTokens = new AccountTokens()

  // 管理面板：host 端的凭据库（临时目录）+ AdminApi
  const credentials = new HostCredentialStore(joinPath(mkdtempSync(joinPath(tmpdir(), 'harness-')), 'creds.json'))
  const hostId = options.hostId ?? '01JGXQ000000000000000000AA'
  // **BindApi 要有真的**：绑定端点的 returnUrl 校验在它里面，
  // 传 undefined 会让整个端点变成 BINDING_DISABLED —— 那测试的就不是校验了。
  const bindApi = new BindApi({
    sessions: new BindingSessions(),
    passkey,
    credentials,
    hostId,
    bindBaseUrl: 'https://relay.test/api/webauthn/bind/page',
    returnUrlAllowlist: [],
  })
  const admin = new AdminApi({ credentials, activeCredentials, bindApi, hostId })

  // **deviceLookup 依赖 gateway**（在线状态的唯一真相），
  // 而 gateway 又需要 server —— 所以用一次间接引用打破先后。
  let gatewayRef
  let tunnelRouterRef
  const { PageSessions } = await import('../../src/tunnel-router.js')
  const { TunnelRegistry } = await import('../../src/tunnel-registry.js')
  const { TunnelTokens } = await import('../../src/tunnel-tokens.js')
  const { attachTunnelRoutes } = await import('../../src/tunnel-routes.js')
  const { userHandleForHostId: hostUserHandle } = await import('../../src/tunnel-router.js')
  const pageSessions = new PageSessions()
  const tunnelRegistry = new TunnelRegistry()
  const tunnelTokens = new TunnelTokens()
  const server = createRelayServer({
    login, register, passkey, admin,
    adminPage: () => renderAdminPage({ hostId, hostName: 'harness' }),
    // **与生产同源**：能力表就是 hello.ack 里那一份，不另算。
    serverInfo: () => ({ capabilities: options.serverCapabilities ?? [] }),
    // **隧道路由层**：放在 server.js 的兜底位置，只接「中继不认识」的路径。
    // 测试里有专门一组断言盯着它不会吞掉中继自己的端点。
    tunnelRouter: async (req, res) => {
      const { createTunnelRouter } = await import('../../src/tunnel-router.js')
      if (tunnelRouterRef === undefined) {
        tunnelRouterRef = createTunnelRouter({ sessions: pageSessions, registry: tunnelRegistry })
      }
      return tunnelRouterRef(req, res)
    },
    // **passkey 验证后种 cookie**：userHandle → 哪台 host。
    // 测试里「在线 host」就是已登记的设备，所以直接按 userHandle 反查。
    pageSessions,
    // **登录之后登记这台机器**：账号 token → userHandle。
    // 中继侧只交出 userHandle（它算不出 hostId，那是零存储的设计）。
    deviceRegisterGrant: (accountToken) => {
      const record = state.accessTokens.get(accountToken)
      if (record === undefined) return { ok: false, code: 'AUTH_INVALID', status: 401 }
      if (typeof record.credentialId !== 'string') {
        return { ok: false, code: 'CREDENTIAL_REQUIRED', status: 403 }
      }
      const userHandle = passkey.userHandleForCredential(record.credentialId)
      if (userHandle === undefined) return { ok: false, code: 'NO_HOST_FOR_CREDENTIAL', status: 404 }
      return { ok: true, userHandle }
    },
    sessionForUserHandle: (userHandle) => {
      for (const deviceId of state.devices.keys()) {
        if (hostUserHandle(deviceId) === userHandle) return deviceId
      }
      return undefined
    },
    tunnelCreate: (req, res) => {
      const json = (r, status, body) => { r.writeHead(status, { 'content-type': 'application/json' }); r.end(JSON.stringify(body)) }
      return tunnelRoutes.handleCreate(req, res, json)
    },
    deviceLookup: (deviceId) => {
      const device = state.devices.get(deviceId)
      if (device === undefined) return undefined
      return { ...device, online: gatewayRef?.connectionsHas?.(deviceId) ?? false }
    },
  })

  const gateway = new Gateway({
    httpServer: server,
    activeCredentials,
    // **能力表由测试显式给** —— 默认空（与生产的默认一致：持久化关）。
    serverCapabilities: options.serverCapabilities ?? [],
    // **待激活的凭据不能连** —— 这道闸放在网关侧，因为它问的是
    // 「这个 credentialId 现在能用吗」，而凭据库在 host 那边。
    isCredentialUsable: (id) => credentials.isUsable(id),
    authenticateAccessToken: (t) => {
      const record = state.accessTokens.get(t)
      // **只有设备令牌能用**：账号令牌是 REST 的，不能拿去开 WS。
      // 不区分的话，登录 token 就能当设备身份 —— 那等于绕过设备登记。
      return record?.kind === 'device' ? record : undefined
    },
    ...(options.helloTimeoutMs === undefined ? {} : { helloTimeoutMs: options.helloTimeoutMs }),
    // 测试里也把网关日志打出来：否则「没收到帧」只能靠猜。
    log: options.log ?? (() => {}),
  })
  // 回填：deviceLookup 在 server 构造时就注册了，而 gateway 那时还没有。
  gatewayRef = gateway

  // **隧道路由挂在 server 上**（WS upgrade + 申请端点），
  // 与上面对 createRelayServer 的两个回调是同一组东西。
  const tunnelRoutes = attachTunnelRoutes(server, {
    authenticateAccessToken: (t) => state.accessTokens.get(t),
    registry: tunnelRegistry,
    tokens: tunnelTokens,
    publicOrigin: `http://127.0.0.1:${server.address()?.port ?? 0}`,
    userHandleFor: (hostId) => (state.devices.has(hostId) ? hostId : undefined),
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()

  return {
    /** 让下一次 passkey 登录直接成功，带指定的 userHandle —— 测「验证之后做什么」。 */
    setNextPasskeyLogin: (v) => {
      nextPasskeyLogin = v === undefined
        ? undefined
        : async () => ({ ok: true, account: `passkey:${v.userHandle}`, credentialId: v.credentialId, userHandle: v.userHandle })
    },
    /** 拿一个账号 token（测试用）。 */
    loginToken: async () => {
      const res = await fetch(`http://127.0.0.1:${port}/api/webauthn/login/session`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'probe@local.test', password: 'probe-only-local-2026' }),
      })
      return (await res.json()).token
    },
    /** 页面会话表 —— 断言 cookie 落到了正确的 host。 */
    pageSessions,
    base: `http://127.0.0.1:${port}`,
    ws: `ws://127.0.0.1:${port}/`,
    state,
    passkey,
    credentials,
    activeCredentials,
    accountTokens,
    close: async () => {
      gateway.close()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}
