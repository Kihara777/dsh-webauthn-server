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
import { DeviceStore } from './device-store.js'
import { userHandleForHostId } from './tunnel-router.js'
import { Gateway } from './gateway.js'
import { PasskeyService } from './passkey.js'
import { RelaySessions } from './relay-sessions.js'
import { redisFromEnv } from './redis.js'
import { AccountTokens, ActiveCredentials } from './account-tokens.js'
import { HostCredentialStore } from './host-credentials.js'
import { BindingSessions } from './binding-sessions.js'
import { BindApi } from './bind-api.js'
import { AdminApi } from './admin-api.js'
import { renderAdminPage } from './admin-page.js'

const PORT = Number(process.env.PORT ?? 8899)
/**
 * WebAuthn 的两个参数**必须与浏览器地址栏一致**，否则校验必失败：
 *
 *     RP_ID     纯域名（不带与端口）   e.g. harukax.lan
 *     RP_ORIGIN 完整 origin（含端口）  e.g. http://harukax.lan:8899
 *
 * 默认 localhost 只为本机自测；用手机访问时必须显式覆盖成局域网域名。
 */
const RP_ID = process.env.RP_ID ?? 'localhost'
const RP_ORIGIN = process.env.RP_ORIGIN ?? `http://localhost:${PORT}`
// **经反代访问时，浏览器看到的 origin 是反代那个**（含端口 8625）。
// WebAuthn 的 origin 校验按浏览器地址栏比对 —— 所以生产用这一条。
// ## 绑定地址（2026-11-27 实机踩到）
//
// `0.0.0.0` **只是 IPv4**。手机访问 `harukax.lan` 时优先解析到 IPv6，
// 而服务没听 IPv6 → 连接失败 → 浏览器看到 502。
//
// 实测：`harukax.lan` 同时有 A（192.168.31.235）与 AAAA（240e:…::816），
// 但 curl IPv4 通、IPv6 连不上。**症状看起来像「服务没起」。**
//
// `::` 在 Linux 上默认是双栈（v6only=0），同时收 IPv4 与 IPv6。
// 但 `::` 也会暴露到公网 IPv6 —— 所以这个默认值只在**显式**设置 BIND 时生效，
// 而 `main.js` 自己的默认仍是回环。
const BIND = process.env.BIND ?? '127.0.0.1'

/**
 * ## 密码登录：**仅用于测试与开发**（2026-11-29 她定的 A 方案）
 *
 * 设计里不该有密码 —— 身份来自安全密钥。但端到端测试需要一条
 * **稳定、可脚本化**的路径：passkey 需要真人碰钥匙，测不了。
 *
 * 所以它保留，但受两个条件约束：
 *
 *     ① **必须显式开启**：`PROBE_ACCOUNT` 与 `PROBE_PASSWORD` 都要设。
 *        生产部署不设，于是 `/api/webauthn/login/session` 对任何输入都返回 401。
 *     ② 启动时打一行显眼的日志 —— 免得有人在生产里开着它而不知道。
 *
 * **将来移除时**：删掉这段、删掉 `login()` 里的密码分支、
 * 删掉 `scripts/probe-*.mjs` 的登录步骤。它们是一组，不能只删一处。
 */
const ACCOUNT = process.env.PROBE_ACCOUNT
const PASSWORD = process.env.PROBE_PASSWORD
const PASSWORD_LOGIN_ENABLED = typeof ACCOUNT === 'string' && ACCOUNT !== ''
  && typeof PASSWORD === 'string' && PASSWORD !== ''

/** 账户令牌表。**内存、重启即失效。** 它记着「这个 token 来自哪把钥匙」。 */
const accountTokens = new AccountTokens()
/** 「哪把钥匙正在被用」—— 管理界面排序与断开要用。 */
const activeCredentials = new ActiveCredentials()

/** 内存里的 session 表。**重启即失效**——探测用，不落盘。 */
const tokens = new Map()

async function login(body) {
  // ## passkey 那条路要先分出来（2026-12-06 修）
  //
  // 原来这里第一件事就是查 email / password —— 而 `passkey/finish`
  // 调过来时带的是 `{ passkeyAccount, credentialId }`，**没有那两个字段**。
  //
  // 于是它直接 400，**passkey 登录从第一天起就不可能成功**。
  // 而它上面的断言（`finish` 里已经验过签名）本该是唯一的凭据。
  if (typeof body?.passkeyAccount === 'string' && body.passkeyAccount !== '') {
    const expiresAt = Date.now() + 7 * 24 * 3600 * 1000
    const token = accountTokens.issue({
      account: body.passkeyAccount,
      expiresAt,
      // **credentialId 一路带着** —— 它是「这个 token 来自哪把钥匙」的唯一来源。
      ...(typeof body.credentialId === 'string' ? { credentialId: body.credentialId } : {}),
    })
    return { ok: true, account: body.passkeyAccount, token, expiresAt, displayName: body.passkeyAccount }
  }

  const account = typeof body?.email === 'string' ? body.email.trim() : ''
  const password = typeof body?.password === 'string' ? body.password : ''
  if (!account || !password) return { ok: false, code: 'INVALID_MESSAGE', status: 400 }
  // **没开启就一律拒**：连「有没有这个账号」都不该泄漏。
  if (!PASSWORD_LOGIN_ENABLED) return { ok: false, code: 'AUTH_INVALID', status: 401 }
  if (account !== ACCOUNT || password !== PASSWORD) {
    // **不要在错误里区分「账号不存在」与「密码错」**——
    // 那是一个账号枚举口子，而自托管实例的账号名往往就是邮箱。
    return { ok: false, code: 'AUTH_INVALID', status: 401 }
  }
  const expiresAt = Date.now() + 7 * 24 * 3600 * 1000
  // **credentialId 从调用方来**：passkey 登录时它带着；密码登录时没有。
  const token = accountTokens.issue({ account: body?.passkeyAccount ?? account, expiresAt, credentialId: body?.credentialId })
  return { ok: true, account: body?.passkeyAccount ?? account, token, expiresAt, displayName: account }
}

/**
 * 登记表落盘的位置。环境变量优先，便于容器里挂一个卷。
 *
 * **不放进 Redis**：那一份存的是会话，可丢；这一份存的是身份，不可丢。
 * 两者混在一起，就会在「会话过期」时连身份一起清掉。
 */
const DEVICE_STORE_PATH = process.env.DSH_DEVICE_STORE ?? './data/devices.json'

/**
 * 设备登记表 —— **落盘**（2026-12-06 改）。
 *
 * 它记的是「这台机器是谁」，不是「谁做了什么」。丢掉它意味着
 * 所有 host 必须**重新绑定**，而那不是零存储该付出的代价。
 *
 * token / 会话 / 访问记录仍然只活在内存里。
 */
const devices = new DeviceStore(DEVICE_STORE_PATH)
/** 按 deviceId 找它当前的 token 记录（撤销时核对归属用）。 */
function accessTokensOf(deviceId) {
  const out = []
  for (const meta of accessTokens.values()) if (meta.deviceId === deviceId) out.push(meta)
  return out
}
/** accessToken → { deviceId, role }。网关握手时查这张表。 */
const accessTokens = new Map()

function token(length = 32) {
  // 16..MAX 的 UTF-8 串；用 hex 保证字符集安全，长度可控。
  let out = ''
  while (out.length < length) out += crypto.randomUUID().replace(/-/g, '')
  return out.slice(0, length)
}

/**
 * 登记一台设备。
 *
 * ⚠️ 它引用 `relaySessions`，而那个 const 在本文件**后面**才初始化
 * （要等 Redis 连接）。**只要 register 在服务器起来之后才被调用就没问题** ——
 * 而它只在收到 HTTP 请求时调用。挪代码时留意这条。
 */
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
  // **credentialId 要一路传下来**：register 的调用方（passkey 登录后那次）
  // 知道这次登记是用哪把钥匙完成的。查不到时留空 —— 密码登录的设备没有它。
  const credentialId = body?.credentialId ?? body?.passkeyCredentialId
  accessTokens.set(tokens.accessToken, {
    deviceId: device.deviceId,
    role: device.role,
    identityKey: device.identityKey,
    ...(credentialId === undefined ? {} : { credentialId }),
  })

  // ## 会话持久化：**勾了才写**（2026-12-01）
  //
  // `remember` 是用户在 host 面板上那个「自动登录」复选框。
  // 而它能不能勾，取决于这台中继支不支持（见 /api/webauthn/info）——
  // **两条都满足才写**，缺一条都不写。
  //
  // 不勾时那个 token **只活在内存里**：重启即失效，而用户看到的
  // 就是「登录过期」需要重新启用。那正是零存储的含义。
  const issued = await relaySessions.issue({
    token: tokens.accessToken,
    deviceId: device.deviceId,
    identityKey: device.identityKey,
    remember: body?.remember === true,
  })

  return { ok: true, tokens, sessionPersisted: issued.persisted }
}

/**
 * passkey 凭据落盘的位置。
 *
 * **不放进 Redis**：那一份存的是会话（可丢）；这一份存的是
 * 「这台机器用哪把钥匙」（不可丢 —— 丢了要重绑）。
 */
const PASSKEY_STORE_PATH = process.env.DSH_PASSKEY_STORE ?? './data/passkey-credentials.json'

const passkey = new PasskeyService({ rpID: RP_ID, origin: RP_ORIGIN, storePath: PASSKEY_STORE_PATH })

/**
 * 反代把 `/passkey/*` 转到本服务（lighttpd 不会自动剥前缀）。
 *
 * 所以这里包一层：**在进 `createRelayServer` 之前把前缀去掉**，
 * 服务本身仍然只认 `/api/webauthn/...`，与直连时行为一致 ——
 * **一处代码，两种入口**，不会出现「经反代能用、直连不能」这种漂移。
 *
 * 要不要做取决于 `STRIP_PREFIX`（默认 `/passkey`）。
 */
const STRIP_PREFIX = process.env.STRIP_PREFIX ?? '/passkey'
// ── 管理面板的底层 ────────────────────────────────────────────────
const hostId = process.env.HOST_ID ?? 'dev-host'
const hostName = process.env.HOST_NAME ?? 'localhost'
// **凭据库落盘**：这是唯一持久化的东西，重启后绑定还在。
const credentials = new HostCredentialStore(process.env.CREDENTIALS_PATH ?? './data/credentials.json')
const bindSessions = new BindingSessions()
const bindApi = new BindApi({
  sessions: bindSessions,
  passkey,
  credentials,
  hostId,
  // server 上的绑定页（之后会真的存在；现在只用于生成跳转地址）
  bindBaseUrl: process.env.BIND_BASE_URL ?? 'https://dsh.g41.moe/passkey/bind',
  returnUrlAllowlist: (process.env.RETURN_URL_ALLOWLIST ?? '').split(',').filter(Boolean),
})
const admin = new AdminApi({ credentials, activeCredentials, bindApi, hostId })

const inner = createRelayServer({
  login,
  register,
  passkey,
  admin,
  adminPage: () => renderAdminPage({ hostId, hostName }),
  // **与检测同源**：这份能力表就是判断「自动登录能不能用」的那一份。
  //
  // 用闭包而不是现值 —— `relaySessions` 在下面才构造（它要等 Redis 连接，
  // 而 createRelayServer 是同步的）。箭头函数在**调用时**求值，所以
  // 服务器一收到请求就一定能拿到已构造好的那一份。
  serverInfo: () => ({ capabilities: relaySessions.capabilities() }),
  /**
   * 登录之后登记这台机器。
   *
   * **验的是账号 token**（passkey 登录拿到的那个），而不是设备 token ——
   * 一台还没登记的机器正是不可能有设备 token 的状态。
   *
   * 返回 hostId：**它必须等于那把钥匙的 userName**。中继不替 host 决定
   * 自己叫什么，但会核对「你声称的 hostId 是不是这把钥匙指向的那一台」。
   */
  /**
   * 登记这台机器。
   *
   * ## **中继不知道 hostId，也不需要知道**（2026-12-06 改）
   *
   * 原来这里靠 `passkey.userHandleForCredential(credentialId)` 反推 ——
   * 而那要中继存着公钥库。**它存不住**：中继是零存储的，
   * 一重启库就空了，于是「重启后重新登录」变成了「重启后必须重绑」。
   *
   * 而她指出的正是这一层多余：
   *
   *     绑定是 host ↔ 钥匙 的事
   *     中继要的只是**寻址** —— 把 client 引到哪台 host
   *
   * 所以：hostId 由 host 自己带上来（它当然知道），中继只校验
   * **userHandle 确实是 sha256(hostId) 派生的那一个** —— 纯计算，
   * 不需要任何存储。
   *
   * 「这把钥匙属于这台 host」由 host 自己验（它存着公钥）。
   */
  deviceRegisterGrant: (accountToken, declaredHostId, keyMaterial) => {
    const record = accountTokens.get?.(accountToken) ?? accountTokens.verify?.(accountToken)
    if (record === undefined) return { ok: false, code: 'AUTH_INVALID', status: 401 }
    // **hostId 必须由调用方给** —— 中继不会替它猜。
    if (typeof declaredHostId !== 'string' || declaredHostId === '') {
      return { ok: false, code: 'HOST_ID_REQUIRED', status: 400 }
    }
    // 算一遍就够了，**不查任何库**。
    const userHandle = userHandleForHostId(declaredHostId)

    // ## **顺手把钥匙交给中继**（2026-12-07，她定的 A+B 合成）
    //
    // 绑定只在 host 那边发生 —— 中继不参与。而中继要验「登录的人是本人」，
    // 就得有那把钥匙的公钥。
    //
    // 所以：**首次连接时由 host 交上来**，中继存一份（落盘，重启不丢）。
    //
    // 中继不判断这把钥匙"对不对" —— 它只负责**以后用它验登录**。
    // 而那正是 passkey 的意义：证明「本人」。
    if (keyMaterial !== undefined && typeof keyMaterial === 'object') {
      const { credentialId, publicKey, transports } = keyMaterial
      if (typeof credentialId === 'string' && typeof publicKey === 'string') {
        passkey.adoptCredential({
          credentialId,
          publicKey,
          userHandle,
          transports: Array.isArray(transports) ? transports : [],
        })
      }
    }

    return { ok: true, userHandle }
  },
  /**
   * 撤销一台设备的登记（2026-12-05）。
   *
   * ## 它解决什么
   *
   * host 要重新生成 hostId（换身份）时，中继上那条旧登记就成了孤儿 ——
   * 永远连不上，也不会自己消失。所以要有一个"销账"的入口。
   *
   * ## 鉴权：靠那把还没废的钥匙
   *
   * 调用方带着 passkey 登录得到的 accountToken，中继由它反推
   * credentialId → userHandle，再核对**这个 deviceId 是否属于同一台**。
   *
   * 而"同一台"怎么判？中继算不出 hostId（那是零存储的设计）——
   * 但它不需要：登记时那条记录里已经存了 `credentialId`，
   * **那正是"这台设备是用哪把钥匙登记的"**。同一个 credentialId
   * 就是同一台。
   *
   * ## 撤销后
   *
   * 删登记 + 删它的 access/refresh token + 清掉持久会话。
   * 之后那台机器再连会被网关拒（token 查不回来），
   * **而这正是"旧身份失效"该有的样子。**
   */
  deviceRevoke: ({ accountToken, deviceId }) => {
    const record = accountTokens.get?.(accountToken) ?? accountTokens.verify?.(accountToken)
    if (record === undefined) return { ok: false, code: 'AUTH_INVALID', status: 401 }
    const callerCredential = record.credentialId
    if (typeof callerCredential !== 'string') {
      // 密码登录说不清是哪台机器 —— 与 register-grant 同一个理由。
      return { ok: false, code: 'CREDENTIAL_REQUIRED', status: 403 }
    }
    const device = devices.get(deviceId)
    if (device === undefined) return { ok: false, code: 'NO_SUCH_DEVICE', status: 404 }
    // **同一把钥匙登记的才算同一台。** 别的一律拒绝 ——
    // 一个账号下可能有多台机器。
    const owner = accessTokensOf(deviceId).find((t) => typeof t.credentialId === 'string')
    if (owner !== undefined && owner.credentialId !== callerCredential) {
      return { ok: false, code: 'NOT_YOURS', status: 403 }
    }
    devices.delete(deviceId)
    // token 一并清掉：留着的话那台机器还能连一次。
    for (const [tok, meta] of accessTokens) {
      if (meta.deviceId === deviceId) accessTokens.delete(tok)
    }
    return { ok: true, deviceId }
  },
  // **单台查询**（不是目录，见 server.js 那段注释）。
  //
  // 在线状态来自 gateway 的连接表 —— 那是唯一知道「谁真的连着」的地方。
  // **不能只看 devices Map**：登记过的设备可能早就掉线了。
  deviceLookup: (deviceId) => {
    const device = devices.get(deviceId)
    if (device === undefined) return undefined
    return {
      ...device,
      online: gateway.connectionsHas?.(deviceId) ?? false,
    }
  },
  log: (message, detail) => console.log(`[relay] ${message}`, detail ?? ''),
})

// **前缀剥离**：反代把 `/passkey/*` 原样转过来（lighttpd 不剥），
// 而 `createRelayServer` 只认 `/api/webauthn/...`。这里在事件层改写 `req.url`，
// 于是**同一份代码、两种入口**：直连 `:8899/api/webauthn/...` 与
// 经反代 `:8625/passkey/api/webauthn/...` 走的是同一条路径。
//
// 用 `prependListener` 而不是 `on`：`createServer` 的回调是在构造时注册的，
// 普通 `on` 会排在它**后面**，改写就不生效 —— 那是最容易写错的地方。
const server = inner
if (STRIP_PREFIX !== '') {
  server.prependListener('request', (req, _res) => {
    if (typeof req.url === 'string' && req.url.startsWith(STRIP_PREFIX)) {
      req.url = req.url.slice(STRIP_PREFIX.length) || '/'
    }
  })
}

// 网关挂在同一个 HTTP server 上 —— 客户端连的是 `ws://host:port/`，
// 与 REST 端点同源同端口。**分成两个端口会让客户端连不上**（它只认一个 baseUrl）。
/**
 * 会话持久化 —— **默认关**（2026-11-30 她定的）。
 *
 *     PERSISTENT_SESSIONS=1  → 声明能力，host 才能勾「自动登录」
 *     不设                   → 只放内存，重启即「登录过期」
 *
 * **默认值是一种承诺，承诺要给保守的那一边。**
 */
const persistentRequested = process.env.PERSISTENT_SESSIONS === '1'

// **只在真的要持久化时才去连 Redis。**
// 不设 PERSISTENT_SESSIONS 的部署不该因为「没配 Redis」而报一堆错 ——
// 那会让「默认零存储」这条承诺看起来像个配置问题。
const redisBackend = persistentRequested
  ? await redisFromEnv({ log: (m, d) => console.log(`[relay] ${m}`, d ?? '') })
  : undefined

const relaySessions = new RelaySessions({
  persistent: persistentRequested,
  backend: redisBackend,
})

// **把结论打出来**：三种情形看起来都一样（「自动登录能不能勾」），
// 而原因完全不同 —— 而不打日志的话，那个问题查不到根。
console.log(persistentRequested
  ? (redisBackend === undefined
    ? '[relay] ⚠️  要求持久化会话，但没有可用的 Redis —— 已降级为内存，自动登录不可用'
    : '[relay]   会话持久化已启用（Redis）')
  : '[relay]   会话只放内存 —— 重启后全部退回「登录过期」（默认，零存储）')

const gateway = new Gateway({
  httpServer: server,
  // accessToken → 设备记录。**这就是登录与网关之间的那条缝**：
  // REST 侧登录 + 登记产出的 token，WS 侧 hello 时拿回来查。
  authenticateAccessToken: (token) => accessTokens.get(token),
  activeCredentials,
  // **能力表由部署配置决定**，不是写死的常量 —— 声明了就必须做得到。
  serverCapabilities: relaySessions.capabilities(),
  log: (message, detail) => console.log(`[gateway] ${message}`, detail ?? ''),
})

server.listen({ port: PORT, host: BIND, ipv6Only: false }, () => {
  console.log(`[relay] listening on http://${BIND}:${PORT}`)
  console.log(`[relay]   passkey rpID=${RP_ID} origin=${RP_ORIGIN}`)
  console.log(`[relay]   GET  /api/webauthn/providers`)
  // **这行要显眼**（2026-11-29）：密码登录只该出现在测试环境，
  // 而「开着它而不知道」是那种能一直活到生产的疏忽。
  console.log(PASSWORD_LOGIN_ENABLED
    ? '[relay] ⚠️  密码登录已启用（仅测试用）—— 生产部署不要设 PROBE_ACCOUNT'
    : '[relay]   POST /api/v1/auth/login（密码登录已禁用）')
  console.log(`[relay]   GET  /health`)
  console.log(`[relay]   WS   /            （hello / enc / ping）`)
})
