/**
 * 路由层：浏览器的一个请求，落到哪台 host 上。
 *
 * ## 判定链路
 *
 *     请求进来（任意路径，只要不是中继自己的）
 *         ↓
 *     ① 读页面会话 cookie（由 passkey 验证之后种下）
 *         ↓
 *     ② 会话里有 hostId → 算 userHandle → 查 TunnelRegistry（**O(1)**）
 *         ↓
 *     ③ 命中 → tunnel.forward(req, res)
 *        没有会话 → 401（**引导用户先做 passkey 验证**）
 *        有会话但隧道不在 → 502（host 离线）
 *
 * ## 为什么 cookie 里存的是「会话 id」而不是 hostId
 *
 *     cookie: dsh_page=<32 字节随机>
 *         ↓
 *     服务器内存里：sessionId → { hostId, userHandle, expiresAt }
 *         ↓
 *     **浏览器拿不到 hostId**，改了也没用（那只是一张不透明的票）
 *
 * 而整张会话表在内存里，**不落盘、不进数据库** —— 这是她 2026-11-27 定的。
 *
 * ## 为什么不需要逐个算哈希
 *
 * 会话建立时就已知道 hostId，userHandle 由 `userHandleForHostId` 算一次。
 * 之后每次请求只是 `registry.get(userHandle)` —— 一次 Map 查询。
 */

import { randomBytes } from 'node:crypto'
// **userHandle 的算法在 dsh-passkey 那边**（src/host-id.js）。
// 中继与插件必须用同一个实现 —— 两处各写一遍一定会漂。
//
// 而中继这边只用到「从 hostId 算 userHandle」这一个函数，
// 所以直接做一个本地副本，并有一条测试盯着两份一致。
import { createHash } from 'node:crypto'

const USER_HANDLE_BYTES = 16
/** 与 dsh-passkey/src/host-id.js 的 `userHandleForHostId` **必须逐字节一致**。 */
export function userHandleForHostId(hostId) {
  return createHash('sha256').update(String(hostId), 'utf8').digest().subarray(0, USER_HANDLE_BYTES).toString('base64url')
}

/** 页面会话有效期。**一次访问的长度**：浏览器关掉就该结束。 */
const DEFAULT_SESSION_TTL_MS = 12 * 60 * 60 * 1000

export const PAGE_SESSION_COOKIE = 'dsh_page'

/**
 * 页面会话表 —— **内存，零存储**。
 *
 * sessionId → { hostId, userHandle, credentialId, expiresAt }
 */
export class PageSessions {
  constructor({ ttlMs = DEFAULT_SESSION_TTL_MS } = {}) {
    this.ttlMs = ttlMs
    this.entries = new Map()
  }

  /**
   * passkey 验证通过之后建一条会话。
   *
   * @param {{ hostId: string, credentialId?: string }} options
   * @returns {{ sessionId: string, cookie: string }}
   */
  create({ hostId, credentialId }) {
    const sessionId = randomBytes(32).toString('base64url')
    this.entries.set(sessionId, {
      hostId,
      userHandle: userHandleForHostId(hostId),
      credentialId,
      expiresAt: Date.now() + this.ttlMs,
    })
    this.#sweep()
    return { sessionId, cookie: this.cookieFor(sessionId) }
  }

  /**
   * 生成 Set-Cookie。
   *
   * **HttpOnly**：脚本读不到它（XSS 拿不走）。
   * **Secure**：只走 https。
   * **SameSite=Lax**：跨站导航带得上，跨站子请求带不上 ——
   *   而 dsh webui 的所有请求都是同站的，所以 Lax 够用且更安全。
   * **Path=/**：webui 的路径遍布全站，只能给根。
   */
  cookieFor(sessionId) {
    return `${PAGE_SESSION_COOKIE}=${sessionId}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.floor(this.ttlMs / 1000)}`
  }

  /** 从 Cookie 头里取会话 id。 */
  static parseCookie(headerValue) {
    if (typeof headerValue !== 'string') return undefined
    for (const part of headerValue.split(';')) {
      const [name, ...rest] = part.trim().split('=')
      if (name === PAGE_SESSION_COOKIE) return rest.join('=')
    }
    return undefined
  }

  /** 查会话。过期的一并清掉。 */
  get(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    const entry = this.entries.get(sessionId)
    if (entry === undefined) return undefined
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(sessionId)
      return undefined
    }
    return entry
  }

  /** 主动销毁（登出、或那把钥匙被作废时）。 */
  destroy(sessionId) {
    return this.entries.delete(sessionId)
  }

  /** 作废某台 host 的所有会话 —— 那把钥匙被 revoke 时用。 */
  destroyForHost(hostId) {
    let removed = 0
    for (const [id, entry] of this.entries) {
      if (entry.hostId === hostId) { this.entries.delete(id); removed += 1 }
    }
    return removed
  }

  #sweep() {
    const now = Date.now()
    for (const [id, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(id)
    }
  }

  get size() {
    return this.entries.size
  }
}

/**
 * 建一个路由处理器。
 *
 * @param {object} options
 * @param {PageSessions} options.sessions
 * @param {import('./tunnel-registry.js').TunnelRegistry} options.registry
 * @param {(message: string, detail?: unknown) => void} [options.log]
 * @returns {(req, res) => Promise<boolean>} 处理了返回 true，不是它的请求返回 false
 */
export function createTunnelRouter({ sessions, registry, log = () => {} }) {
  return async function routeToTunnel(req, res) {
    const sessionId = PageSessions.parseCookie(req.headers.cookie)
    const session = sessions.get(sessionId)

    if (session === undefined) {
      // **没有会话 ≠ 没有隧道**：用户还没做 passkey 验证。
      // 401 而不是 404 —— 客户端据此知道「去登录」而不是「地址错了」。
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: { code: 'PASSKEY_REQUIRED' } }))
      return true
    }

    const tunnel = registry.get(session.userHandle)
    if (tunnel === undefined) {
      // **有会话但隧道不在** = host 离线。与「没有会话」是两件事，
      // 混成同一个错误会让用户以为要重新登录。
      res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: { code: 'HOST_OFFLINE', hostId: session.hostId } }))
      return true
    }

    // 登记表里存的就是 HostTunnel 实例（见 tunnel-registry.js 的 attach 签名）。
    const hostTunnel = tunnel.tunnel
    if (hostTunnel === undefined) {
      // **这里不该发生** —— 发生了说明登记表与隧道实例脱节，
      // 而那会让所有请求都 502 而原因查不出来。
      log('登记表里没有 tunnel 实例', { hostId: session.hostId })
      res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: { code: 'TUNNEL_BROKEN' } }))
      return true
    }

    await hostTunnel.forward(req, res)
    return true
  }
}

/**
 * ## 关于「同一个浏览器只能连一台 host」
 *
 * 这是 **2026-11-29 她确认的取舍**，理由不是偷懒：
 *
 *     dsh 前端    发硬编码的 `/api/...`   ← 没有 basePath 可配
 *     cookie      域名级，一个浏览器一份
 *         ↓
 *     两条加起来：**同一个浏览器同时连两台在 HTTP 层做不到**
 *         （除非用子域名，而我们的设计明确不要子域名）
 *
 * 所以「切到另一台」= 重新走一次 passkey 验证，cookie 被覆盖。
 * 那也正是「一次验证 = 一次选择」的自然含义。
 *
 * 这条约束写在这里而不是只写在提交信息里 —— 因为它是一个
 * **用户可感知的产品行为**，而产品行为不该只活在 commit 里。
 */
export const ONE_HOST_PER_BROWSER = 'by-design-2026-11-29'
