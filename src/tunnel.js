/**
 * 中继侧的隧道：接受 host 拨号，并把浏览器请求翻译成 hostc 帧。
 *
 * ## 它在整体里的位置
 *
 *     host 拨号 ──WS──► 这里 ──登记──► TunnelRegistry (userHandle → socket)
 *                                        ▲
 *     浏览器请求 ──HTTP──► 中继 ──查表──┘
 *                ◄──Open/Head/Data/End 帧──► host ──► 本地 dsh
 *
 * ## 为什么帧层用 vendor 的
 *
 * `encodeFrame` / `decodeFrame` / `OpenMessage` / `HeadMessage` 全部来自
 * `vendor/hostc`（上游 `akazwz/hostc`，Apache-2.0）。**帧的字节布局
 * 是那种「写错了也能跑但偶尔丢数据」的地方**，自己实现不值得。
 *
 * 我们写的是**编排**：谁听哪个端口、一条请求对应哪个 stream id、
 * 何时发 End。
 *
 * ## stream id 的分配
 *
 * 每条隧道有自己的 id 空间（`MAX_STREAM_ID` 之内）。**两边不必一致** ——
 * 中继侧的 id 只要在那条连接上唯一即可，host 用它找回自己的流。
 */
import { randomUUID } from 'node:crypto'
import {
  FrameType,
  decodeFrame,
  encodeFrame,
  encodeText,
} from '../vendor/hostc/dist/protocol/index.js'

/** HTTP 方法白名单 —— 与上游 `authorizeUpstream` 一致，不额外放宽。 */
const ALLOWED_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])

/**
 * 一条 host 隧道（中继侧）。
 *
 * 它持有那个 WebSocket，负责把一个 HTTP 请求编成帧发出去、
 * 再把回来的帧还原成对 `res` 的写入。
 */
export class HostTunnel {
  /**
   * @param {import('ws').WebSocket} socket
   * @param {{ userHandle: string, hostId: string, log?: Function }} options
   */
  constructor(socket, { userHandle, hostId, log = () => {} }) {
    this.socket = socket
    this.userHandle = userHandle
    this.hostId = hostId
    this.log = log
    /** streamId → 这条请求的状态 */
    this.streams = new Map()
    this.nextStreamId = 1
  }

  /** 这条 socket 还能用吗。 */
  get alive() {
    // WebSocket.OPEN === 1；用字面量避免把 ws 的常量引进来。
    return this.socket.readyState === 1
  }

  /**
   * 转发一条 HTTP 请求。
   *
   * 返回一个 Promise：**在收到 HEAD 帧时 resolve**（那时状态码与响应头已知）。
   * body 随后通过 `onData` 陆续写入。
   *
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  forward(req, res) {
    const method = (req.method ?? 'GET').toUpperCase()
    if (!ALLOWED_METHODS.has(method)) {
      // **分开写**：链式的 `writeHead(405).end()` 依赖 writeHead 返回 res，
      // 而那只在真实 Node 里成立 —— 测试里用假 res 就炸了。
      // 更重要的是：分开写能一眼看出「405 之后必须 end」。
      res.writeHead(405)
      res.end()
      return Promise.resolve()
    }

    const streamId = this.nextStreamId
    // 回绕：协议允许 1..0xffffffff，到顶就从头来（那些旧 id 早就结束了）。
    this.nextStreamId = this.nextStreamId >= 0xffffffff ? 1 : this.nextStreamId + 1

    return new Promise((resolve) => {
      const state = { res, resolved: false, headSent: false }
      this.streams.set(streamId, state)

      // **Open 帧**：方法、路径、头、有没有 body
      const hasBody = method !== 'GET' && method !== 'HEAD'
      this.#send(FrameType.Open, streamId, {
        method,
        // Origin-form：path 加 query，总以 `/` 开头。**原样转，不改写路径** ——
        // 改写会让 dsh webui 里那些绝对路径引用全部失效。
        path: req.url ?? '/',
        headers: headersOf(req),
        body: hasBody,
      })

      // 请求体逐块发
      if (hasBody) {
        req.on('data', (chunk) => {
          this.#sendBytes(FrameType.Data, streamId, chunk)
        })
        req.on('end', () => {
          this.#send(FrameType.End, streamId)
        })
      } else {
        this.#send(FrameType.End, streamId)
      }

      // 客户端提前断开：告诉 host 中止这条流，别让它继续往一个死连接写。
      res.on('close', () => {
        if (this.streams.delete(streamId)) {
          this.#send(FrameType.Reset, streamId, 'CLIENT_CLOSED')
        }
      })

      state.resolve = resolve
    })
  }

  /** 收到一帧。由拨号端点那边转发进来。 */
  onFrame(frame) {
    const state = this.streams.get(frame.stream)
    if (state === undefined) {
      // **未知 stream 不该炸** —— host 那边的 Reset 之后再来的帧是正常的。
      return
    }

    switch (frame.type) {
      case FrameType.Head: {
        const head = JSON.parse(new TextDecoder().decode(frame.payload))
        // **状态码与头在这一刻就定下来** —— 之后只往 body 里写。
        if (!state.headSent && !state.res.headersSent) {
          state.res.writeHead(head.status, toNodeHeaders(head.headers))
          state.headSent = true
        }
        // Promise 在 HEAD 时就 resolve：调用方不必等整个 body。
        if (!state.resolved) { state.resolved = true; state.resolve?.() }
        if (head.body !== true) this.#finish(frame.stream)
        return
      }
      case FrameType.Data:
        if (!state.res.writableEnded) state.res.write(Buffer.from(frame.payload))
        return
      case FrameType.End:
        this.#finish(frame.stream)
        if (!state.resolved) { state.resolved = true; state.resolve?.() }
        return
      case FrameType.Reset:
        // host 那边中止了：**结束响应而不是留着** —— 否则浏览器一直转圈。
        this.#finish(frame.stream)
        if (!state.resolved) { state.resolved = true; state.resolve?.() }
        return
      case FrameType.Text:
        // WebSocket 文本消息。最小版本先不接 —— 见文件尾的说明。
        return
      default:
        return
    }
  }

  #finish(streamId) {
    const state = this.streams.get(streamId)
    if (state === undefined) return
    this.streams.delete(streamId)
    if (!state.res.writableEnded) state.res.end()
  }

  #send(type, streamId, message) {
    if (!this.alive) return
    this.socket.send(encodeFrame(type, streamId, new TextEncoder().encode(JSON.stringify(message))))
  }

  #sendBytes(type, streamId, bytes) {
    if (!this.alive) return
    this.socket.send(encodeFrame(type, streamId, new Uint8Array(bytes)))
  }

  /** socket 断了：把还挂着的响应都结束掉。 */
  destroy() {
    for (const streamId of [...this.streams.keys()]) {
      const state = this.streams.get(streamId)
      if (state !== undefined && !state.res.writableEnded) {
        // **502 而不是直接断**：浏览器至少能看到一个明确的失败。
        if (!state.res.headersSent) state.res.writeHead(502)
        state.res.end()
        state.resolve?.()
      }
      this.streams.delete(streamId)
    }
  }
}

/** 把 Node 的 req 头转成 HeaderList。**去掉逐跳头**（RFC 9110 §7.6.1）。 */
/** 「这一页是经中继转发的客户端页面」—— 由**我们的中继**加上。 */
export const CLIENT_PAGE_HEADER = 'x-dsh-client-page'

function headersOf(req) {
  const out = []
  // ## 中继主动标记「这是客户端页面」（2026-12-05 她定的）
  //
  // host 需要区分两种页面：
  //
  //     host 页面    直连 dsh（harukax.lan:8625）     ← 可以改 hostId
  //     client 页面  经中继转发（dsh.g41.moe）         ← **不行**
  //
  // 而这两种请求到了 host 那一层长得一样 —— 除非由中继主动说明。
  //
  // **为什么这一侧加是对的**：浏览器伪造不了「中继没加」这件事。
  // 反方向（host 注入 nonce）不成立 —— 中继转发的是同一份 HTML。
  //
  // 同名头一律先剔掉：不让上游带着一个假值进来。
  const forged = []
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue
    const lower = name.toLowerCase()
    if (lower === CLIENT_PAGE_HEADER) continue
    if (HOP_BY_HOP.has(lower)) continue
    if (Array.isArray(value)) {
      for (const v of value) out.push([name, v])
    } else {
      out.push([name, value])
    }
  }
  // **最后再追加我们自己那一份** —— 剔掉伪造的之后写真的。
  out.push([CLIENT_PAGE_HEADER, '1'])
  return out
}

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

/** HeaderList → Node 的 writeHead 颜色对象。 */
function toNodeHeaders(list) {
  const out = {}
  for (const [name, value] of list ?? []) {
    const lower = name.toLowerCase()
    if (HOP_BY_HOP.has(lower)) continue
    // 重复的头（如 set-cookie）要保留成数组。
    if (out[name] === undefined) out[name] = value
    else if (Array.isArray(out[name])) out[name].push(value)
    else out[name] = [out[name], value]
  }
  return out
}

/** 生成一条隧道 id（给 `POST /api/v1/tunnels` 的响应）。 */
export const newTunnelId = () => randomUUID()

/**
 * ## 还没做的：WebSocket 转发
 *
 * `dsh` 的 webui 用 SSE 做主事件流（那是普通 HTTP，上面已经支持），
 * 但有些面板用 WS。那一层要：
 *
 *     · 浏览器升级请求 → Open{websocket:[…]} 帧
 *     · host 回来的 Head{status:101} + Text/Data 帧
 *     · 中继这边把 res 升级成 socket 再逐帧转
 *
 * **故意先不做**：先让 HTTP 那条路在真机上通，再加 WS。
 * 一次加两层，坏了分不清是哪层。
 */
export const WEBSOCKET_FORWARDING = 'not-implemented'
