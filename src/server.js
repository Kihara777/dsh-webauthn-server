/**
 * 最小的中继 HTTP 层。
 *
 * 这一版只回答两件事：**「你支持哪些登录方式」** 与 **「登录」。**
 * 别的端点先不写——因为判据只有一个：
 *
 *     原版 dsh-go / 原版 Host 插件连上来，认不认我们声明的 provider 表。
 *
 * 认了，后面的设备登记、网关、网页隧道才有意义；不认，写多少都是白写。
 *
 * ## 端点契约的来源
 *
 * 不是猜的。原版客户端就是这么读的：
 *
 *     packages/plugin/src/server-api.ts:221  oauthProviders()
 *       GET /api/v1/auth/oauth/providers
 *       → { items: [{ id, displayName, startUrl, qrStartUrl? }],
 *           capabilities: { devicePairing?: 'dsh-pairing-v1' } }
 *
 * 它对每个 provider 做这些校验（抄自 :252 的 isOAuthEntryPath）：
 *   · id 匹配 /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/，且不能重复
 *   · displayName 非空、≤128 字符、无控制字符
 *   · startUrl 匹配 /^\/api\/v1\/auth\/[^\s\\#]*$/，且不含 `.` `..` `%`
 *
 * **所以 passkey 能挂上去，靠的是它本来就允许任意 provider id**——
 * 这不是钻空子，是它设计里就有的扩展点。
 *
 * 404 的处理也照抄：客户端对 404 会退回两条 legacy 路径（zhihu / github），
 * 而对**网络错误或格式错误**直接抛。所以这个端点**必须存在且合法**，
 * 返回 500 或坏 JSON 都会让客户端整个失败，而不是「少一个 provider」。
 */
import { createServer } from 'node:http'
import { userHandleForHostId } from './tunnel-router.js'
import { readFile } from 'node:fs/promises'

/** 端点前缀。客户端硬编码 `/api/v1/...`，改不了。 */
const API = '/api/v1'

/**
 * 我们声明的 provider 表。
 *
 * `dsh-go-pairing-v1` 那条不是我们编的：客户端在 `capabilities.devicePairing
 * === 'dsh-pairing-v1'` 时会**自己**追加一个 id 为 `dsh-go-pairing-v1` 的
 * provider（server-api.ts:257）。我们只要声明那个 capability，
 * 二维码配对入口就回来了——而上游最小版的 server 根本没有这个能力。
 */

/**
 * 最小验证页 —— 只做两件事：注册一把钥匙、然后用它登录。
 *
 * **为什么内联在 server 里**：这是自托管实例的引导页，不该依赖任何外部资源
 * （离线可用、也没有 CDN 信任问题）。它刻意不引入框架。
 *
 * 用的是浏览器原生 `navigator.credentials`，**没有 WebAuthn 客户端库** ——
 * 编解码只有两处（base64url 与 ArrayBuffer 互转），自己写比多一个依赖清楚。
 */
const PASSKEY_PAGE = `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>DSH Remote — 安全密钥</title>
<style>
  :root { color-scheme: dark }
  body { font: 16px/1.6 system-ui, sans-serif; max-width: 40rem; margin: 3rem auto; padding: 0 1rem; background:#111; color:#eee }
  h1 { font-size: 1.4rem; margin-bottom: .25rem }
  p.sub { color:#999; margin-top:0 }
  button { font: inherit; padding:.6rem 1.2rem; margin:.4rem .4rem .4rem 0; border-radius:.5rem; border:1px solid #444; background:#222; color:#eee; cursor:pointer }
  button:disabled { opacity:.4; cursor:default }
  pre { background:#000; padding:1rem; border-radius:.5rem; overflow:auto; font-size:.85rem; white-space:pre-wrap }
  .ok { color:#6c6 } .bad { color:#f66 }
</style>
<h1>安全密钥</h1>
<p class="sub">插上 YubiKey，然后点一个按钮。</p>
<p id="ctx" class="sub"></p>
<button id="reg">注册这把钥匙</button>
<button id="login">用这把钥匙登录</button>
<pre id="out">就绪。</pre>
<script>
const out = document.getElementById('out')
const log = (msg, cls) => { out.innerHTML += (cls ? '<span class="'+cls+'">'+msg+'</span>' : msg) + String.fromCharCode(10) }
// 这里刻意不用正则字面量：整页是模板字符串，反斜杠加斜杠会在渲染时被吃掉，
// 于是正则变成语法错误。用 split/join 与码点运算，这类转义问题从根上不存在。
// 同一类错已经犯了两次，所以下面一行注释都不写反斜杠。
const b64url = (buf) => {
  const b = btoa(String.fromCharCode.apply(null, new Uint8Array(buf)))
  return b.split('+').join('-').split('/').join('_').split('=').join('')
}
const fromB64url = (s) => {
  let t = s.split('-').join('+').split('_').join('/')
  return Uint8Array.from(atob(t), (c) => c.charCodeAt(0))
}

// 相对当前页面目录：这一页既可从 /api/v1/auth/passkey/start 直连打开，
// 也可能经反代挂在 /passkey/api/v1/auth/passkey/start。
// 写绝对路径会让经反代那一路打到 dsh 上（401/404），
// 而按钮看起来毫无反应 —— 因为 fetch 在等一个不会来的响应。
const HERE = location.pathname.replace(new RegExp('/start$'), '/')
async function post(path, body) {
  const res = await fetch(HERE + path, {
    method: 'POST', headers: {'content-type':'application/json'},
    body: JSON.stringify(body ?? {}),
  })
  const data = await res.json()
  if (!res.ok) throw new Error(data?.error?.code + ' ' + (data?.error?.detail ?? ''))
  return data
}

const run = async (btn, fn) => {
  btn.disabled = true
  out.innerHTML = ''
  try { await fn() } catch (e) { log('✘ ' + e.message, 'bad') } finally { btn.disabled = false }
}
// **WebAuthn 只在安全上下文可用**（https / localhost / 127.0.0.1）。
// 用局域网域名 + http 打开时，navigator.credentials 直接是 undefined，
// 而报错只说 "Cannot read properties of undefined" —— 完全看不出是这个原因。
// 所以这里先自己检一遍，把话说在前面。
const ctxEl = document.getElementById('ctx')
if (!window.isSecureContext || !navigator.credentials) {
  ctxEl.innerHTML = '<span class="bad">这个地址不是安全上下文，WebAuthn 不可用。'
    + '请用 http://localhost:8625/... 或 https 打开。</span>'
}
const regBtn = document.getElementById('reg')
const loginBtn = document.getElementById('login')
regBtn.onclick = () => run(regBtn, async () => {
    log('→ 取注册选项…')
    const options = await post('register/begin', { userName: 'dsh-remote' })
    options.challenge = fromB64url(options.challenge)
    options.user.id = fromB64url(options.user.id)
    if (options.excludeCredentials) options.excludeCredentials = options.excludeCredentials.map(c => ({ ...c, id: fromB64url(c.id) }))

    log('→ 等待你碰一下钥匙…')
    const cred = await navigator.credentials.create({ publicKey: options })
    const payload = {
      id: cred.id, rawId: b64url(cred.rawId), type: cred.type,
      response: {
        clientDataJSON: b64url(cred.response.clientDataJSON),
        attestationObject: b64url(cred.response.attestationObject),
        transports: cred.response.getTransports ? cred.response.getTransports() : [],
      },
      clientExtensionResults: cred.getClientExtensionResults(),
    }
    const done = await post('register/finish', { credential: payload, userHandle: b64url(options.user.id) })
    log('✔ 注册成功：' + done.account, 'ok')
})

loginBtn.onclick = () => run(loginBtn, async () => {
    log('→ 取登录选项…')
    const options = await post('begin')
    options.challenge = fromB64url(options.challenge)
    if (options.allowCredentials) options.allowCredentials = options.allowCredentials.map(c => ({ ...c, id: fromB64url(c.id) }))

    log('→ 等待你碰一下钥匙…')
    const cred = await navigator.credentials.get({ publicKey: options })
    const payload = {
      id: cred.id, rawId: b64url(cred.rawId), type: cred.type,
      response: {
        clientDataJSON: b64url(cred.response.clientDataJSON),
        authenticatorData: b64url(cred.response.authenticatorData),
        signature: b64url(cred.response.signature),
        userHandle: cred.response.userHandle ? b64url(cred.response.userHandle) : null,
      },
      clientExtensionResults: cred.getClientExtensionResults(),
    }
    const done = await post('finish', { credential: payload })
    log('✔ 登录成功：' + done.account + '  token 长度 ' + String(done.token).length, 'ok')
})
</script>
`

const PROVIDERS = {
  items: [
    {
      // 安全密钥（WebAuthn）。id 只用 `[a-zA-Z0-9_-]`，符合客户端正则。
      id: 'passkey',
      displayName: '安全密钥',
      startUrl: '/api/webauthn/login/page',
    },
  ],
  capabilities: {
    devicePairing: 'dsh-pairing-v1',
  },
}

function json(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    // **必须 no-store**：这是认证发现，缓存住会让用过期的 provider 表登录。
    'cache-control': 'no-store',
  })
  res.end(text)
}

function html(res, status, body) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    // **no-store**：这是一次性页面，缓存住会复用旧挑战。
    'cache-control': 'no-store',
  })
  res.end(body)
}

async function readBody(req, limit = 64 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw Object.assign(new Error('body too large'), { status: 413 })
    chunks.push(chunk)
  }
  if (size === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw Object.assign(new Error('invalid json'), { status: 400 })
  }
}

export function createRelayServer({ login, register, passkey, admin, adminPage, deviceLookup, tunnelRouter, tunnelCreate, pageSessions, sessionForUserHandle, deviceRegisterGrant, deviceRevoke, serverInfo, log = () => {} } = {}) {
  return createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://placeholder')
    const path = url.pathname
    try {
      // ── 认证发现 ────────────────────────────────────────────────
      // 客户端**先问这个**再决定渲染哪些登录按钮，所以它必须是第一个能用的端点。
      if (req.method === 'GET' && path === '/api/webauthn/providers') {
        return json(res, 200, PROVIDERS)
      }

      // ── 健康检查 ────────────────────────────────────────────────
      // upstream 的 /health 是独立分支，不是静态页；就绪探针判它才准。
      if (req.method === 'GET' && (path === '/health' || path === '/healthz')) {
        return json(res, 200, { ok: true })
      }

      // ── 登录 ────────────────────────────────────────────────────
      // 产物必须恰好是 { account, token, expiresAt }：
      //   packages/plugin/src/server-api.ts:19   account: string
      // `account` 在客户端眼里是不透明字符串，**所以它由我们的认证后端决定**，
      // 不是「邮箱」。passkey 的 userHandle、OAuth 的 sub 都可以当它。
      if (req.method === 'POST' && path === '/api/webauthn/login/session') {
        const body = await readBody(req)
        const result = await login(body)
        if (!result.ok) return json(res, result.status ?? 401, { error: { code: result.code } })
        return json(res, 200, {
          account: result.account,
          token: result.token,
          expiresAt: result.expiresAt,
          profile: { displayName: result.displayName ?? result.account },
          isAdmin: false,
        })
      }

      // ── 设备登记 ────────────────────────────────────────────────
      // `authorizeWithAccount` 登录成功后会**立刻**调这个端点，
      // 所以它缺了的话，整条登录在客户端看来是「The Server rejected the request」——
      // 而不是「登录成功但没设备」。**这是最容易误判成「认证失败」的地方。**
      //
      // 返回形状来自 deviceTokenPairSchema（`.strict()`，多一个字段都不行）：
      //     { accessToken, accessTokenExpiresAt, refreshToken, refreshTokenExpiresAt }
      //     token 是 16..MAX 的 UTF-8 串；时间戳是正的 int
      if (req.method === 'POST' && path === '/api/webauthn/devices') {
        const body = await readBody(req)
        const result = await register(body, req)
        if (!result.ok) return json(res, result.status ?? 401, { error: { code: result.code } })
        // **把「到底存下来没有」一并告诉调用方**。
        // 用户勾了自动登录而中继存不住（没开持久化）时，host 要能知道 ——
        // 否则它会以为勾上了，而重启后一切照旧丢失。
        return json(res, 200, {
          ...result.tokens,
          ...(result.sessionPersisted === undefined ? {} : { sessionPersisted: result.sessionPersisted }),
        })
      }

      // ── 登录之后登记这台机器（2026-11-29）────────────────────────
      //
      // ## 它解决的是哪一步
      //
      //     用户在面板点「连接中继」
      //         ↓ 跳到中继做 passkey 登录（拿账号 token）
      //         ↓ **调这里**：用账号 token 换一个登记授权
      //         ↓ host 再用它去 /devices/register 换设备 token
      //
      // 为什么分成两跳而不是一条命令：登记要带 identityKey，而那是 host
      // 自己的东西，中继不该替它填。所以这里只做「这台机器的持有者是谁」
      // 的判断，其余由 host 自己提交。
      //
      // **它验的是账号 token**，不是设备 token —— 一台还没登记的机器
      // 正是不可能有设备 token 的状态。
      if (req.method === 'POST' && path === '/api/webauthn/devices/grant' && deviceRegisterGrant !== undefined) {
        const header = req.headers.authorization ?? ''
        const accountToken = header.startsWith('Bearer ') ? header.slice(7) : ''
        // **hostId 由调用方带上来**（2026-12-06）：中继不查库，只做纯计算。
        // 而它必须先读 body —— 不读的话 sockets 上残留的字节会污染下一个请求。
        const body = await readBody(req)
        const declaredHostId = body !== null && typeof body.hostId === 'string' ? body.hostId : undefined
        // **钥匙由 host 交上来**：中继在绑定时不参与，所以第一次连接时收。
        const keyMaterial = body !== null && typeof body.key === 'object' ? body.key : undefined
        const result = deviceRegisterGrant(accountToken, declaredHostId, keyMaterial)
        if (!result.ok) return json(res, result.status ?? 401, { error: { code: result.code } })
        return json(res, 200, result)
      }

      // ── 服务器自描述（**只读**）──────────────────────────────────
      //
      // ## 为什么要有这一条
      //
      // 「这台中继会不会存我的会话」直接影响用户的选择（要不要开自动登录）。
      // 而那个答案**不能让用户去猜**，也不能让两个页面的说法不一致。
      //
      // ## 关键：与检测走同一数据源
      //
      // 中继判断「支不支持自动登录」用的是 `relaySessions.capabilities()`。
      // **这个端点读的就是同一个东西** —— 不是另写一份判断。
      //
      // 两份判断一定会漂，而漂了之后页面会承诺中继做不到的事。
      const info = serverInfo?.()
      // ── 撤销一台设备的登记（2026-12-05）───────────────────────
      //
      // 用途：host 要换 hostId 时，先把中继上那条旧登记"销账"。
      // 没有它的话，旧登记会变成孤儿 —— 永远连不上，也不会自己消失。
      //
      // 鉴权靠**那把还没废的钥匙**（accountToken），中继由它反推
      // credentialId，再核对这个 deviceId 是否属于同一把钥匙登记的。
      if (req.method === 'DELETE' && path.startsWith('/api/webauthn/devices/') && deviceRevoke !== undefined) {
        const deviceId = decodeURIComponent(path.slice('/api/webauthn/devices/'.length))
        if (deviceId === '') return json(res, 400, { error: { code: 'INVALID_MESSAGE' } })
        const header = req.headers.authorization ?? ''
        const accountToken = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : ''
        if (accountToken === '') return json(res, 401, { error: { code: 'AUTH_REQUIRED' } })
        const result = await deviceRevoke({ accountToken, deviceId })
        if (!result.ok) return json(res, result.status ?? 400, { error: { code: result.code } })
        return json(res, 200, { ok: true, deviceId: result.deviceId })
      }
      if (req.method === 'GET' && path === '/api/webauthn/info' && info !== undefined) {
        return json(res, 200, {
          // **能力表** —— 与 hello.ack 里那份同源。
          capabilities: info.capabilities,
          // 一句话说清「零存储」在这台服务器上的实际含义。
          storage: {
            // 会话会不会持久化。**false = 零存储生效**。
            persistentSessions: info.capabilities.includes('persistent-sessions.v1'),
            // 磁盘上会有哪些东西 —— 如实列，不美化。
            onDisk: ['设备登记（deviceId + identityKey）'],
            neverOnDisk: ['会话内容', '访问记录', '哪把钥匙连过哪台机器'],
          },
          // 自动登录能不能用 —— **由上面的能力推出来，不单独判断**。
          autoLoginAvailable: info.capabilities.includes('persistent-sessions.v1'),
        })
      }

      // ── 绑定页 ──────────────────────────────────────────────────
      //
      // **纯静态**：这一页自己不做任何网络请求，读 location.hash 里的
      // p / c / r，做完 WebAuthn 就 302 跳回 host。
      //
      // 换句话说：**中继连「绑定成功没有」都不知道。**
      // 它只提供这份 JS，而数据全程走浏览器与 host 之间的 fragment。
      // ── 两张页面 + 一份共用模块（2026-12-02）──────────────────
      //
      // 原来是**一张页面 + 一个 `m` 参数**切换绑定与登录。拆开之后：
      //
      //     /api/webauthn/bind/page   绑定（create）
      //     /api/webauthn/login/page  登录（get）
      //     /api/webauthn/page.js     **共用逻辑**
      //
      // 两页各自只是一层薄壳 —— 意图写在名字里，不用读 URL 才知道它做什么。
      // 而 `m` 参数那种设计还有一个隐蔽的代价：`if (mode === 'get')` 那半
      // 在默认路径下永远走不到，**走不到就等于没测**。
      const pageFiles = {
        '/api/webauthn/bind/page': 'bind.html',
        '/api/webauthn/login/page': 'login.html',
      }
      if (req.method === 'GET' && pageFiles[path] !== undefined) {
        const html = await readFile(new URL(`../public/${pageFiles[path]}`, import.meta.url), 'utf8')
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          // **no-store**：页面带着一次性的 fragment 参数，
          // 缓存住会让用户重放旧数据。
          'cache-control': 'no-store',
        })
        res.end(html)
        return undefined
      }
      if (req.method === 'GET' && path === '/api/webauthn/page.js') {
        const js = await readFile(new URL('../public/webauthn.js', import.meta.url), 'utf8')
        res.writeHead(200, {
          'content-type': 'text/javascript; charset=utf-8',
          // **可长期缓存**：它是纯粹的静态逻辑，不含任何用户数据。
          //
          // 而「离线可用」正是靠这一条 —— 下载过一次之后，
          // 后续即使断网，浏览器也能从缓存里拿到它。
          //
          // 内容变则 URL 该变（带 rev）；现在没有 rev，所以给一个短些的
          // max-age 而不是 immutable：**变了要能被换掉**。
          'cache-control': 'public, max-age=3600',
        })
        res.end(js)
        return undefined
      }

      // ── 单台设备查询（**不是目录**）──────────────────────────────
      //
      // ## 与上游的区别（2026-11-29 她定的）
      //
      // 上游有 `GET /api/v1/devices` 列出**所有** host，用户在列表里选一台。
      // 我们的客户端不这样：**它已经从 passkey 里知道 hostId 了**
      // （钥匙里那条记录就是它），所以它只需要问「这一台在不在」。
      //
      // **不实现列表端点**：没人用，而多一个端点就多一处能说错话的地方。
      //
      // 返回里必须有 `identityKey` —— client 靠它发起 Noise 握手，
      // 而控制帧里没有这个字段（协议里就没有）。
      const deviceMatch = /^\/api\/webauthn\/devices\/([^/]+)$/.exec(path)
      if (req.method === 'GET' && deviceMatch !== null && deviceLookup !== undefined) {
        const deviceId = decodeURIComponent(deviceMatch[1])
        const found = deviceLookup(deviceId)
        if (found === undefined) {
          // **不在就是 404**，不要说「存在但离线」—— 两种情形对 client 的意义不同。
          return json(res, 404, { error: { code: 'DEVICE_NOT_FOUND' } })
        }
        return json(res, 200, {
          deviceId: found.deviceId,
          name: found.name,
          platform: found.platform,
          role: found.role,
          identityKey: found.identityKey,
          // **在线是列表端点给不了的实时信息**，而 client 要不要尝试连接取决于它。
          online: found.online === true,
          ...(found.lastSeenAt === undefined ? {} : { lastSeenAt: found.lastSeenAt }),
        })
      }

      // ── 申请一条隧道（host 用）──────────────────────────────────
      //
      // **必须显式声明**，不能靠下面的兜底逻辑 —— 那样它就跟「用户想访问
      // 某台 host 的 webui」没法区分了。
      if (req.method === 'POST' && path === '/api/webauthn/tunnels' && tunnelCreate !== undefined) {
        return tunnelCreate(req, res)
      }

      // ── 安全密钥（WebAuthn）──────────────────────────────────────
      //
      // 四个端点，成对使用（begin 给浏览器出选项，finish 校验结果）。
      // 路径都在 `/api/v1/auth/` 之下 —— 客户端对 provider 的 `startUrl`
      // 有正则约束 `/^\/api\/v1\/auth\/[^\s\\#]*$/`。
      if (passkey !== undefined && path.startsWith('/api/webauthn/login/')) {
        const action = path.slice('/api/webauthn/login/'.length)
        const body = req.method === 'POST' ? await readBody(req) : {}

        // 只允许 POST（除了 start 那个浏览器跳转入口）。
        if (req.method !== 'POST' && action !== 'start') {
          return json(res, 405, { error: { code: 'METHOD_NOT_ALLOWED' } })
        }

        if (action === 'start') {
          // provider 表里的 `startUrl` 指向这里。**返回一段 HTML**，
          // 它会调 `passkey/begin` 再调 `navigator.credentials.get()`。
          // 不直接 302 到别的站：那样浏览器会把它当外部跳转。
          return html(res, 200, PASSKEY_PAGE)
        }

        if (action === 'begin') {
          // ## **先收钥匙，再出 challenge**（2026-12-07 修顺序）
          //
          // 之前 `adoptCredential` 放在 `devices/grant` 里，而 host 的
          // 调用顺序是 `login/finish` → `grant` —— **finish 在收钥匙之前**，
          // 于是它永远查不到，永远 UNKNOWN_CREDENTIAL。
          //
          // 而 `begin` 是这条链上最早的入口：那时还没验，只是"我来登录"。
          // 趁这时把 host 带来的那把钥匙收下，`finish` 才有东西可验。
          //
          // **中继不验证这一份的真实性** —— 「这把钥匙属于这台 host」
          // 是 host 的判断。中继用它只做一件事：证明「登录的人是本人」。
          const adopted = body?.key
          if (adopted !== null && typeof adopted === 'object'
            && typeof adopted.credentialId === 'string'
            && typeof adopted.publicKey === 'string') {
            passkey.adoptCredential({
              credentialId: adopted.credentialId,
              publicKey: adopted.publicKey,
              // **userHandle 由中继自己算** —— 不信 host 报的。
              userHandle: typeof adopted.hostId === 'string'
                ? userHandleForHostId(adopted.hostId)
                : (typeof adopted.userHandle === 'string' ? adopted.userHandle : ''),
              transports: Array.isArray(adopted.transports) ? adopted.transports : [],
            })
          }
          const { options } = await passkey.beginLogin()
          return json(res, 200, options)
        }
        if (action === 'finish') {
          const result = await passkey.finishLogin({ response: body.credential ?? body })
          if (!result.ok) return json(res, 401, { error: { code: result.code, detail: result.detail } })

          // **这里就是「一次验证同时完成身份与寻址」的落地点**（2026-11-29）。
          //
          // 用户刚才在系统对话框里选的是钥匙里哪一条记录 —— 而那条记录的
          // userHandle 是 `sha256(hostId)[0..16]`。所以：
          //
          //     userHandle → 字典查到是哪台 host → 种 cookie
          //         ↓
          //     **不需要任何额外的「你要连哪台机器」这一步**
          let pageSession
          if (sessionForUserHandle !== undefined && pageSessions !== undefined) {
            const hostId = sessionForUserHandle(result.userHandle)
            if (hostId === undefined) {
              // **验证过了但没有对应的 host**：钥匙里的那条记录指向一台
              // 不在这台中继上的机器。这该说清楚，而不是让用户反复重试。
              return json(res, 404, { error: { code: 'NO_HOST_FOR_CREDENTIAL' } })
            }
            const created = pageSessions.create({ hostId, credentialId: result.credentialId })
            pageSession = created
          }

          // **产物与密码登录完全同形** —— 客户端只把它当不透明字符串。
          // 但把 credentialId 一起带下去：它是「这个 token 来自哪把钥匙」的唯一来源。
          const session = await login({
            passkeyAccount: result.account,
            credentialId: result.credentialId,
          })
          if (pageSession !== undefined) {
            // **Set-Cookie 与响应体一起给**：客户端拿 token，浏览器拿 cookie。
            res.setHeader('set-cookie', pageSession.cookie)
          }
          return json(res, 200, session)
        }
        if (action === 'register/begin') {
          const { options } = await passkey.beginRegistration({
            userName: body.userName ?? 'dsh-remote',
            displayName: body.displayName,
          })
          return json(res, 200, options)
        }
        if (action === 'register/finish') {
          const result = await passkey.finishRegistration({
            response: body.credential ?? body,
            userHandle: body.userHandle,
          })
          if (!result.ok) return json(res, 400, { error: { code: result.code, detail: result.detail } })
          return json(res, 200, { account: result.account, credentialId: result.credentialId })
        }
        return json(res, 404, { error: { code: 'NOT_IMPLEMENTED', action } })
      }

      // ── host 管理面板 ────────────────────────────────────────────
      //
      // **它在 host 而不在 server**：中继是公网入口，上面任何管理界面
      // 都是扩大了的攻击面。而 host 在本地、只有主人能碰。
      if (admin !== undefined && (path === '/admin' || path.startsWith('/admin/'))) {
        // 面板本身（HTML）
        if (req.method === 'GET' && (path === '/admin' || path === '/admin/')) {
          return html(res, 200, adminPage())
        }
        // 面板背后的 JSON 接口
        const action = path.slice('/admin/'.length)
        if (req.method === 'GET' && action === 'api/devices') {
          return json(res, 200, { ok: true, devices: admin.list() })
        }
        if (req.method === 'POST' && (action === 'api/revoke' || action === 'api/disconnect' || action === 'api/rename')) {
          const body = await readBody(req)
          const credentialId = body?.credentialId
          if (typeof credentialId !== 'string') {
            return json(res, 400, { ok: false, code: 'INVALID_MESSAGE' })
          }
          const fn = action === 'api/revoke' ? admin.revoke
            : action === 'api/disconnect' ? admin.disconnect
              : (id) => admin.rename(id, body.name)
          const result = fn.call(admin, credentialId)
          return json(res, result.ok ? 200 : 409, result)
        }
        if (req.method === 'POST' && action === 'api/bind') {
          const body = await readBody(req)
          const result = admin.startBinding({ returnUrl: body?.returnUrl, label: body?.label })
          return json(res, result.ok ? 200 : 400, result)
        }
        return json(res, 404, { ok: false, code: 'NOT_IMPLEMENTED', action })
      }

      // ── 剩下的都可能是「想访问某台 host 的 webui」────────────────
      //
      // **这是路由层唯一该在的位置**：所有中继自己的端点都已在上面的
      // if 链里返回了，走到这里说明这个路径不是中继的。
      //
      // 而她 2026-11-29 担心的正是这一点：接上之后会不会把 `/health`、
      // `/api/v1/auth/*` 这些也吞成 401。
      //
      // 答案是**不会**，前提是：
      //   ① 路由层放在 if 链**之后**（现在就是）
      //   ② 中继自己的每个端点都**无条件 return**（它们都是）
      //
      // 为了让这条前提不会悄悄坏掉，`test/tunnel-wiring.test.js` 里有一条
      // 测试逐个打现有的端点，断言它们**没有被路由层接管**。
      if (tunnelRouter !== undefined) {
        const handled = await tunnelRouter(req, res)
        if (handled === true) return undefined
      }

      // 其余端点还没实现。**明确 404，不要假装成功**——
      // 客户端对 404 有自己的降级路径，对 200 空响应没有。
      return json(res, 404, { error: { code: 'NOT_IMPLEMENTED', path } })
    } catch (error) {
      const status = error?.status ?? 500
      log('request failed', { path, status, message: String(error?.message ?? error) })
      return json(res, status, { error: { code: status === 500 ? 'INTERNAL' : 'BAD_REQUEST' } })
    }
  })
}
