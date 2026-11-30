/**
 * 最小 Redis 客户端 —— **只做我们用到的那四条命令**。
 *
 * ## 为什么不引 ioredis / node-redis
 *
 * 我们只需要 `GET` / `SET … EX` / `DEL` / `PING`。而这两个库各自
 * 带集群、哨兵、Pub/Sub、Lua、连接池……**它们都很好，但我们用不到。**
 *
 * 而这个仓库的前提是「都给你了」——**依赖越少，别人审得完的可能越大。**
 *
 * ## 自己实现协议的风险，与这里怎么压住它
 *
 * RESP 本身很简单（前缀 + 长度 + 内容），而**错误处理才是容易漏的地方**：
 *
 *     · 命令回 `-ERR` 时要抛，不是当普通字符串
 *     · 连接断了要能重连，而**不能把断连当成「键不存在」**
 *     · `AUTH` 之后才能用别的命令
 *
 * 第二条尤其要紧：如果断连被当成「没找到」，那会话会**静默失效** ——
 * 用户被踢下线，而日志里什么都没有。
 */

import net from 'node:net'

/** RESP 里的错误类型 —— 与「值」区分开，因为它必须是异常。 */
class RedisError extends Error {
  constructor(message) {
    super(message)
    this.name = 'RedisError'
  }
}

/**
 * 一个只支持四类命令的最小客户端。
 *
 * 用法：
 *     const redis = new RedisBackend({ url: 'redis://:pass@host:6379' })
 *     await redis.connect()
 *     await redis.set('k', { a: 1 }, 60000)
 */
export class RedisBackend {
  /** @param {{ url: string, connectTimeoutMs?: number, log?: Function }} options */
  constructor({ url, connectTimeoutMs = 5000, log = () => {} }) {
    this.url = new URL(url)
    this.connectTimeoutMs = connectTimeoutMs
    this.log = log
    this.socket = undefined
    /** 排队等待响应的解析器 */
    this.pending = []
    /** 读缓冲 */
    this.buffer = ''
    this.connected = false
    this.closed = false
  }

  /** 建立连接并认证。**失败就抛**，不静默降级。 */
  async connect() {
    const port = Number(this.url.port || 6379)
    const host = this.url.hostname

    await new Promise((resolve, reject) => {
      const socket = net.createConnection({ host, port })
      this.socket = socket
      const timer = setTimeout(() => {
        socket.destroy()
        reject(new Error(`连不上 Redis ${host}:${port}`))
      }, this.connectTimeoutMs)

      socket.once('connect', () => {
        clearTimeout(timer)
        this.connected = true
        resolve()
      })
      socket.on('data', (chunk) => this.#onData(chunk))
      socket.on('error', (error) => {
        clearTimeout(timer)
        // **错误要同时 reject 等待中的请求**，否则它们永远挂着。
        this.#failPending(error)
        if (!this.connected) reject(error)
      })
      socket.on('close', () => {
        this.connected = false
        if (!this.closed) {
          // **连接断了不能假装「键不存在」** —— 那会让会话静默失效。
          this.#failPending(new RedisError('Redis 连接已断开'))
        }
      })
    })

    // AUTH（如果 URL 里有密码）
    const password = this.url.password || undefined
    if (password !== undefined) {
      await this.#command(['AUTH', decodeURIComponent(password)])
    }
    // 选库（如果 URL 里有 path，如 /2）
    const db = this.url.pathname.replace(/^\//, '')
    if (db !== '') await this.#command(['SELECT', db])
  }

  async get(key) {
    const raw = await this.#command(['GET', key])
    if (raw === null || raw === undefined) return undefined
    try {
      return JSON.parse(raw)
    } catch {
      // **存进去的一定是 JSON**；不是就说明被别的东西写过。
      // 这种情况要大声说出来，而不是当成没找到。
      throw new RedisError(`键 ${key} 的内容不是 JSON`)
    }
  }

  async set(key, value, ttlMs) {
    const payload = JSON.stringify(value)
    const seconds = Math.max(1, Math.ceil(ttlMs / 1000))
    await this.#command(['SET', key, payload, 'EX', String(seconds)])
  }

  async del(key) {
    await this.#command(['DEL', key])
  }

  /** 探活。部署自检用它。 */
  async ping() {
    const reply = await this.#command(['PING'])
    return reply === 'PONG'
  }

  close() {
    this.closed = true
    this.socket?.destroy()
    this.socket = undefined
    this.connected = false
  }

  // ── 协议层 ────────────────────────────────────────────────────

  #onData(chunk) {
    this.buffer += chunk.toString('utf8')
    // 一次 data 事件可能带来多条回复，所以循环解析。
    for (;;) {
      const parsed = parseReply(this.buffer, 0)
      if (parsed === undefined) return // 数据不够，等下一片
      this.buffer = this.buffer.slice(parsed.end)
      const waiter = this.pending.shift()
      if (waiter === undefined) {
        // **没人等的回复**：不丢，但要记下来 —— 那意味着我们的
        // 请求/响应计数错位了，而那种错会一路错下去。
        this.log('收到无人等待的 Redis 回复', { value: String(parsed.value).slice(0, 80) })
        continue
      }
      if (parsed.value instanceof RedisError) waiter.reject(parsed.value)
      else waiter.resolve(parsed.value)
    }
  }

  #failPending(error) {
    for (const waiter of this.pending) waiter.reject(error)
    this.pending = []
  }

  #command(args) {
    if (!this.connected) return Promise.reject(new RedisError('Redis 未连接'))
    return new Promise((resolve, reject) => {
      this.pending.push({ resolve, reject })
      // RESP 数组：`*<n>\r\n` 然后每项 `$<len>\r\n<data>\r\n`
      let out = `*${args.length}\r\n`
      for (const arg of args) {
        const bytes = Buffer.byteLength(arg, 'utf8')
        out += `$${bytes}\r\n${arg}\r\n`
      }
      this.socket.write(out)
    })
  }
}

/**
 * 从 buffer 的 offset 起解析一条 RESP 回复。
 *
 * 返回 `undefined` 表示数据还不够 —— **调用方要继续等，而不是当成错误**。
 */
function parseReply(buffer, offset) {
  if (offset >= buffer.length) return undefined
  const kind = buffer[offset]
  const lineEnd = buffer.indexOf('\r\n', offset + 1)
  if (lineEnd < 0) return undefined
  const line = buffer.slice(offset + 1, lineEnd)
  const afterLine = lineEnd + 2

  switch (kind) {
    case '+': // 简单字符串
      return { value: line, end: afterLine }
    case '-': // 错误 —— **必须是异常**
      return { value: new RedisError(line), end: afterLine }
    case ':': // 整数
      return { value: Number(line), end: afterLine }
    case '$': { // 批量字符串
      const length = Number(line)
      if (length === -1) return { value: null, end: afterLine } // nil
      const end = afterLine + length
      if (buffer.length < end + 2) return undefined
      return { value: buffer.slice(afterLine, end), end: end + 2 }
    }
    case '*': { // 数组
      const count = Number(line)
      if (count === -1) return { value: null, end: afterLine }
      const items = []
      let cursor = afterLine
      for (let i = 0; i < count; i += 1) {
        const item = parseReply(buffer, cursor)
        if (item === undefined) return undefined
        items.push(item.value)
        cursor = item.end
      }
      return { value: items, end: cursor }
    }
    default:
      // 不认识的前缀：**说清楚**，不要当成空回复把后面的都带歪。
      return { value: new RedisError(`不认识的 RESP 前缀 ${JSON.stringify(kind)}`), end: afterLine }
  }
}

/**
 * 从环境变量建后端。
 *
 *     REDIS_URL   例如 redis://:password@redis:6379
 *     没设         → 返回 undefined（调用方据此降级成内存）
 */
export async function redisFromEnv({ log = () => {} } = {}) {
  const url = process.env.REDIS_URL
  if (typeof url !== 'string' || url === '') return undefined
  const backend = new RedisBackend({ url, log })
  try {
    await backend.connect()
    const alive = await backend.ping()
    if (!alive) throw new Error('PING 没有回 PONG')
    log('Redis 已连接')
    return backend
  } catch (error) {
    // **连不上就返回 undefined**，让调用方降级成内存 ——
    // 而不是启动失败。**但要把这行打出去**：否则「为什么自动登录不生效」
    // 会变成一个查不到原因的问题。
    log('Redis 连接失败，降级为内存会话', { reason: String(error?.message ?? error).slice(0, 120) })
    backend.close()
    return undefined
  }
}
