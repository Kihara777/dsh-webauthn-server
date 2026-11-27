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
const PROVIDERS = {
  items: [
    {
      // 安全密钥（WebAuthn）。id 只用 `[a-zA-Z0-9_-]`，符合客户端正则。
      id: 'passkey',
      displayName: '安全密钥',
      startUrl: `${API}/auth/passkey/start`,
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

export function createRelayServer({ login, register, log = () => {} } = {}) {
  return createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://placeholder')
    const path = url.pathname
    try {
      // ── 认证发现 ────────────────────────────────────────────────
      // 客户端**先问这个**再决定渲染哪些登录按钮，所以它必须是第一个能用的端点。
      if (req.method === 'GET' && path === `${API}/auth/oauth/providers`) {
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
      if (req.method === 'POST' && path === `${API}/auth/login`) {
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
      if (req.method === 'POST' && path === `${API}/devices/register`) {
        const body = await readBody(req)
        const result = await register(body, req)
        if (!result.ok) return json(res, result.status ?? 401, { error: { code: result.code } })
        return json(res, 200, result.tokens)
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
