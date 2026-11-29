/**
 * 一次性隧道凭证 —— host 拨号时用它认身份。
 *
 * ## 为什么不用长期设备 token 直接拨号
 *
 * 设备 token 是长期凭证（设备登记时发的，用来跑控制连接）。
 * 拿它直接拨隧道意味着：**它一泄漏，攻击者就能自己开一条隧道**，
 * 而那条隧道会与真的那条并存 —— `attach` 的替换逻辑会把真 host 踢下线。
 *
 * 一次性凭证把泄漏窗口压到「申请之后、拨号之前」那几秒，
 * 而且**用过即废**：同一个 token 拨两次，第二次被拒。
 *
 * ## 它绑定什么
 *
 *     token  →  { hostId, userHandle, expiresAt, used }
 *
 * **hostId 与 userHandle 在申请时就已经确定** —— 它们来自设备登记记录
 * （那台 host 自己声称的），而不是拨号时再传一遍。这样拨号端点
 * 不需要相信客户端说的任何东西，只需要相信这个 token。
 *
 * ## 存哪
 *
 * **内存**。重启即失效 —— 而失效的后果只是「host 需要重新申请一次」，
 * 那本来就是它重连时会做的事。
 */

import { randomBytes } from 'node:crypto'

/** 凭证的有效期。**短**：它只该活到拨号完成。 */
export const TUNNEL_TOKEN_TTL_MS = 60_000

export class TunnelTokens {
  constructor({ ttlMs = TUNNEL_TOKEN_TTL_MS } = {}) {
    this.ttlMs = ttlMs
    /** token → { hostId, userHandle, expiresAt } */
    this.entries = new Map()
  }

  /**
   * 发一个凭证。
   *
   * @param {{ hostId: string, userHandle: string, tunnelId: string }} options
   * @returns {string} 43 字符的 base64url（与上游 connectToken 同长度）
   */
  issue({ hostId, userHandle, tunnelId }) {
    if (typeof hostId !== 'string' || hostId === '') throw new TypeError('issue: hostId 不能为空')
    if (typeof tunnelId !== 'string' || tunnelId === '') throw new TypeError('issue: tunnelId 不能为空')
    if (typeof userHandle !== 'string' || userHandle === '') throw new TypeError('issue: userHandle 不能为空')
    // **32 字节 → 43 字符 base64url**，正好是上游那个正则的长度。
    const token = randomBytes(32).toString('base64url')
    // **tunnelId 一起存**：拨号时要核对「用 A 的凭证拨 B 的隧道」。
    this.entries.set(token, { hostId, userHandle, tunnelId, expiresAt: Date.now() + this.ttlMs })
    this.#sweep()
    return token
  }

  /**
   * 核销一个凭证。**用过即废** —— 无论后面拨号成不成功。
   *
   * @param {string} token
   * @returns {{ hostId: string, userHandle: string, tunnelId: string } | undefined}
   */
  consume(token) {
    if (typeof token !== 'string' || token === '') return undefined
    const entry = this.entries.get(token)
    if (entry === undefined) return undefined
    // **先删再判断过期**：过期的也不该留着被反复尝试。
    this.entries.delete(token)
    if (entry.expiresAt <= Date.now()) return undefined
    return { hostId: entry.hostId, userHandle: entry.userHandle, tunnelId: entry.tunnelId }
  }

  /** 清掉过期的（防止长期不拨号把表撑大）。 */
  #sweep() {
    const now = Date.now()
    for (const [token, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(token)
    }
  }

  /** 当前有几张还没用掉的凭证 —— 诊断用。 */
  get pending() {
    return this.entries.size
  }
}
