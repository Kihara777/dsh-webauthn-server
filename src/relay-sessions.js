/**
 * 中继会话存储 —— **默认临时，可显式开启持久化**。
 *
 * ## 这个开关决定了什么
 *
 * 它是「自动登录」这个功能在中继侧的对应物：
 *
 *     临时（默认）    会话只在内存。重启 → 全部退回「登录过期」
 *                     ← **承诺：中继不存任何东西**
 *
 *     持久            写进 Redis。重启 → host 自动回来
 *                     ← 而「不勾自动登录」的那台 host **仍然不写**
 *
 * ## 为什么默认是临时
 *
 * 2026-11-30 她定的：**默认关，而我们的部署实例开着。**
 *
 * 理由不是技术上的 —— 是「默认值应当是最保守的那个」。
 * 一个部署者不读文档也会得到最安全的行为，而想要自动登录的人
 * 必须显式打开它。**默认值是一种承诺，承诺要给保守的那一边。**
 *
 * ## 与「不勾自动登录」的关系
 *
 *     中继支持持久化 + host 勾了   → 写 Redis
 *     中继支持持久化 + host 没勾   → **只放内存**
 *     中继不支持持久化             → 只能放内存，host 那边复选框置灰
 *
 * 第二种情形是**代码自律**的：设施允许写，而我们选择不写。
 * 所以有一条测试专门盯它（`test/unit/relay-sessions.test.js`）。
 */

/** 能力名：中继能持久化会话时在 hello.ack 里声明。 */
export const PERSISTENT_SESSIONS_CAPABILITY = 'persistent-sessions.v1'

/** 默认 TTL：与「自动登录」的语义对齐 —— 长，但不是永久。 */
export const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000

/**
 * 会话存储。
 *
 * @param {object} options
 * @param {boolean} [options.persistent]  设施层是否持久化（Redis 在不在）
 * @param {object} [options.backend]      持久化后端（{ get, set, del }），没有就纯内存
 * @param {number} [options.ttlMs]
 */
export class RelaySessions {
  constructor({ persistent = false, backend, ttlMs = DEFAULT_SESSION_TTL_MS, now = () => Date.now() } = {}) {
    /** 设施层允不允许写持久化后端。**注意：允许 ≠ 会写**。 */
    this.persistent = persistent === true && backend !== undefined
    this.backend = this.persistent ? backend : undefined
    this.ttlMs = ttlMs
    this.now = now
    /** token → { deviceId, identityKey, expiresAt }  **临时层** */
    this.memory = new Map()
  }

  /** 中继向客户端声明的能力 —— 没开持久化就不声明。 */
  capabilities() {
    return this.persistent ? [PERSISTENT_SESSIONS_CAPABILITY] : []
  }

  /**
   * 签一个会话。
   *
   * @param {object} options
   * @param {string} options.token
   * @param {string} options.deviceId
   * @param {string} options.identityKey
   * @param {boolean} options.remember  **host 勾没勾「自动登录」**
   * @returns {Promise<{ persisted: boolean }>}
   */
  async issue({ token, deviceId, identityKey, remember = false }) {
    const record = { deviceId, identityKey, expiresAt: this.now() + this.ttlMs }
    // **一律先进内存** —— 查的时候先看这里，热路径不必等 Redis。
    this.memory.set(token, record)

    // **只有「设施允许」且「用户勾了」才写持久化。**
    // 两条都满足才写，缺一条都不写 —— 而缺第一条的情形由 capabilities()
    // 提前告知，缺第二条的情形由这里保证。
    if (!this.persistent || remember !== true) {
      return { persisted: false }
    }
    await this.backend.set(`relay:session:${token}`, record, this.ttlMs)
    return { persisted: true }
  }

  /**
   * 查一个会话。**先内存，后后端。**
   *
   * 后端命中时**回填内存** —— 否则每次重连都要走一次网络。
   */
  async get(token) {
    if (typeof token !== 'string' || token === '') return undefined

    const local = this.memory.get(token)
    if (local !== undefined) {
      if (local.expiresAt <= this.now()) {
        this.memory.delete(token)
        return undefined
      }
      return local
    }

    if (this.backend === undefined) return undefined
    const remote = await this.backend.get(`relay:session:${token}`)
    if (remote === undefined || remote === null) return undefined
    if (remote.expiresAt <= this.now()) {
      await this.backend.del(`relay:session:${token}`)
      return undefined
    }
    // 回填，免得每次重连都走网络。
    this.memory.set(token, remote)
    return remote
  }

  /** 吊销 —— 作废一把钥匙时要把它的会话一起收掉。 */
  async revoke(token) {
    this.memory.delete(token)
    if (this.backend !== undefined) await this.backend.del(`relay:session:${token}`)
  }

  /** 吊销某台设备的所有会话 —— 作废凭据时用。 */
  async revokeForDevice(deviceId) {
    let removed = 0
    for (const [token, record] of this.memory) {
      if (record.deviceId === deviceId) { this.memory.delete(token); removed += 1 }
    }
    // 持久层只能按 token 删（键是按 token 组织的），所以这里需要
    // 后端支持按设备枚举。**最小实现里不做** —— 见文件尾的说明。
    return removed
  }

  get size() {
    return this.memory.size
  }
}

/**
 * ## 还没做的：按设备枚举持久层
 *
 * `revokeForDevice` 只清了内存。持久层里的那些要等 TTL 自然过期。
 *
 * **为什么先不做**：作废凭据时中继还会吊销设备登记，
 * 而设备登记没了，那个会话就算还在也没法通过 hello 校验
 * （hello 要查设备表）。**所以功能上已经够了，只是存储上留了前缀。**
 *
 * 要做的话需要一个反向索引：`relay:device:<deviceId>` → token 集合。
 */
export const DEVICE_INDEX_PENDING = 'not-implemented'
