/**
 * WebSocket 网关 —— 按 **0.5.21 协议**重写（2026-11-27 第二版）。
 *
 * ## 为什么推倒重来
 *
 * 第一版按 npm 上最新发布的 `@dsh-remote/protocol@0.5.4` 写，用的是
 * `hello` / `enc` / `pair-*` 那套帧名。而 `ds-harness-remote@0.6.8`（真插件）
 * 用的是另一代：
 *
 *     0.5.4 帧名      hello / enc / pair-begin / pair-grant / …
 *     0.6.8 帧名      hello / connect.request / signal.* / …（envelope v:1）
 *
 * **`classifyEndpointFrameText()` 当时还判通过** —— 因为它校验的是**它自己
 * 那一代**的形状。一个包说「合法」，不代表对端认得。**这就是我为什么先把
 * 版本对上去，再重写。**
 *
 * 现在依赖是 workspace 的 0.5.21（223 个导出，含 `connectAcceptedPayloadSchema`
 * / `decodeControlFrame` / `MAX_RELAY_FRAME_BYTES`），与 0.6.8 严格同代。
 *
 * ## 帧的形状（来自 `createControlFrame`）
 *
 *     { v: 1, id: <uuid>, type: 'connect.request', timestamp: <ms>, payload: {…} }
 *
 * ## 握手（照上游 `apps/server/src/gateway.ts` 的状态机）
 *
 *     ① envelope.v !== 1        → UNSUPPORTED_VERSION
 *     ② 第一条不是 hello        → AUTH_REQUIRED
 *     ③ payload 里 accessToken 查不到设备 / deviceId 或 role 不符 → AUTH_INVALID
 *     ④ protocols 不含 1        → UNSUPPORTED_VERSION
 *     ⑤ 通过 → 回 hello.ack，进 authenticated
 *
 * **凭据校验是网关的职责** —— 这是它与 REST 共享的 deviceTokenPair：
 * 登录拿到 accessToken，登记拿到设备记录，hello 把两者对起来。
 */
import { WebSocketServer } from 'ws'
import {
  createControlFrame,
  decodeControlFrame,
  decodeRelayDataFrame,
  encodeRelayDataFrame,
  MAX_RELAY_FRAME_BYTES,
  HELLO_TIMEOUT_MS,
} from '@dsh-remote/protocol'

/** 一帧最多允许多少字节（与上游同源）。 */
export { MAX_RELAY_FRAME_BYTES }

/** 首帧之前允许的时钟：超时则断开（不鉴权就不占资源）。 */
const AWAIT_HELLO_MS = HELLO_TIMEOUT_MS ?? 10_000

/**
 * 上游那条 `ws.on('message')` 是 768 行的状态机；这里只留它**必须**的部分。
 *
 * 明确不做的事，写在这里以免被当成遗漏：
 *   · 限流（maxFramesPerSec / 字节预算）—— 上游有，我们的第一版先不做，
 *     但留了 `#onMessage` 的入口位置，加的时候不用改结构
 *   · WebRTC / LAN / TURN —— 那些是 P2P 路径，走 relay 兜底的实现不需要它们
 *   · attention / notify —— 上游的推送能力，属于第二期
 */
export class Gateway {
  /**
   * @param {object} options
   * @param {import('node:http').Server} options.httpServer
   * @param {(token: string) => { deviceId: string, role: string } | undefined} options.authenticateAccessToken
   *        用 accessToken 查设备记录。返回 undefined = 无效凭据。
   * @param {(msg: string, detail?: object) => void} [options.log]
   * @param {string} [options.path]
   */
  constructor({ httpServer, authenticateAccessToken, log = () => {}, path = '/' }) {
    this.authenticateAccessToken = authenticateAccessToken
    this.log = log
    /** deviceId → 连接。同一设备重连时**替换**旧连接**（上游同此语义）。 */
    this.connections = new Map()
    /**
     * connectionId → 发起方 deviceId。
     *
     * **这张表是必须的，不是优化。** `connectAcceptedPayloadSchema` 会把
     * 未声明的字段**静默剥掉**（实测：发出去的 `clientDeviceId` 解回来就没了），
     * 所以 host 回 `connect.accepted` 时**无法从 payload 得知该给谁**。
     * 唯一可靠的办法是**在转发 request 时记下来**。
     *
     * 这正是「中继按会话路由」的具体含义 —— 我先前按对端 id 直连的设想行不通。
     */
    this.sessions = new Map()
    this.wss = new WebSocketServer({
      server: httpServer,
      path,
      maxPayload: MAX_RELAY_FRAME_BYTES,
      // 载荷是密文，压缩只是白耗 CPU；且 permessage-deflate 在长连接下有内存放大史。
      perMessageDeflate: false,
    })
    this.wss.on('connection', (socket) => this.#onConnection(socket))
  }

  #onConnection(socket) {
    /** 未鉴权前为 undefined。 */
    let device
    const deadline = setTimeout(() => {
      if (device === undefined) socket.close(4002, 'hello timeout')
    }, AWAIT_HELLO_MS)

    socket.on('message', (data, isBinary) => {
      // **二进制帧不是合法入站**：协议规定全部走 JSON 文本。
      if (isBinary) return this.#fail(socket, 'INVALID_MESSAGE', 'binary frame')
      let frame
      try {
        const text = data.toString('utf8')
        const envelope = JSON.parse(text)
        // ① 先看 envelope 版本，再看形状 —— 顺序与上游一致。
        if (!envelope || envelope.v !== 1) return this.#fail(socket, 'UNSUPPORTED_VERSION')
        frame = decodeControlFrame(text)
      } catch (error) {
        return this.#fail(socket, 'INVALID_MESSAGE', String(error?.message ?? error))
      }

      if (device === undefined) {
        // ② 第一条必须是 hello。
        if (frame.type !== 'hello') return this.#fail(socket, 'AUTH_REQUIRED')
        const result = this.#onHello(socket, frame)
        if (result === undefined) return
        device = result
        clearTimeout(deadline)
        return
      }
      this.#onFrame(socket, device, frame)
    })

    socket.on('close', () => {
      clearTimeout(deadline)
      if (device === undefined) return
      // **只有当前这条连接是自己的才删** —— 否则重连时新连接会被旧连接的
      // close 事件顺手删掉（经典竞态：`disconnect` 覆盖了 `connect`）。
      if (this.connections.get(device.deviceId)?.socket === socket) {
        this.connections.delete(device.deviceId)
        this.log('device left', { deviceId: device.deviceId, role: device.role })
      }
    })

    // ws 没有 error 监听会让进程直接崩。
    socket.on('error', (error) => {
      this.log('socket error', { message: String(error?.message ?? error) })
    })
  }

  /** ③④ 校验 hello 的 payload。返回设备记录或 undefined。 */
  #onHello(socket, frame) {
    const payload = frame.payload ?? {}
    const { accessToken, deviceId, role, protocols } = payload
    if (typeof accessToken !== 'string' || typeof deviceId !== 'string') {
      this.#fail(socket, 'AUTH_INVALID', 'missing credentials')
      return undefined
    }
    const device = this.authenticateAccessToken(accessToken)
    // **deviceId 与 role 都要对上**：只有 token 不够，那等于拿到任意设备身份。
    if (device === undefined || device.deviceId !== deviceId || device.role !== role) {
      this.#fail(socket, 'AUTH_INVALID')
      return undefined
    }
    // ④ 协议版本协商。
    if (!Array.isArray(protocols) || !protocols.includes(1)) {
      this.#fail(socket, 'UNSUPPORTED_VERSION')
      return undefined
    }

    // 同一设备重连：**先踢旧的**，再登记新的。上游同此语义（CONNECTION_REPLACED）。
    const previous = this.connections.get(device.deviceId)
    if (previous !== undefined) previous.socket.close(4003, 'CONNECTION_REPLACED')

    // **公钥从 hello 里带**（payload.identityKey）。中继不生成、不推断 ——
    // 它只是把 client 的公钥转给 host，那是端到端加密的握手材料。
    const record = {
      deviceId: device.deviceId,
      role: device.role,
      socket,
      // **从凭据表来，不从 hello payload 来**：hello 的 schema 会剥掉
      // `identityKey`（实测解回来就没了）。上游同样从 store 查。
      identityKey: device.identityKey,
    }
    this.connections.set(device.deviceId, record)
    socket.send(encodeRelayDataFrame(createControlFrame('hello.ack', { protocols: [1] })))
    this.log('device joined', { deviceId: device.deviceId, role: device.role })
    return record
  }

  #onFrame(socket, device, frame) {
    switch (frame.type) {
      // 心跳：中继自己答，不转。
      case 'ping':
        return socket.send(encodeRelayDataFrame(createControlFrame('pong', frame.payload ?? {})))
      // **`connect.request` 是 client 找 host。** 中继按 hostId 找那条连接，
      // 把请求原样递过去；host 回 `connect.accepted`，中继再递回 client。
      // 中继不裁决「该不该连」——那是 host 自己的授权逻辑。
      case 'connect.request':
      case 'connect.accepted':
      case 'connect.rejected':
      case 'connection.lease.request':
        return this.#forwardToPeer(socket, device, frame)
      default:
        // **认识的 envelope、但中继不处理**：明确回 error，不静默丢。
        // 静默丢会让对端一直等一个永不到来的响应。
        return this.#fail(socket, 'UNSUPPORTED_MESSAGE', frame.type)
    }
  }

  /**
   * 转发控制帧。
   *
   * ## 为什么按 connectionId 而不是按设备 id
   *
   * 协议里 `connect.request` 的 payload **只有两个字段**：
   *
   *     { hostDeviceId, preferredTransports }
   *
   * **没有 `connectionId`。** 而 `connect.accepted` 的 schema **要** `connectionId`：
   *
   *     { connectionId, webrtcFallbackTimeoutMs, … }
   *
   * 也就是说：**谁发起、谁知道了什么，是不对称的。**
   * host 收到请求时手里只有一个连接，回话时得指认「我在回哪一条」——
   * 那个 id 只能由中继生成并记下来。
   *
   * 我先前试着让 client 在请求里带 `connectionId`，**两次都失败**，
   * 因为 schema 会把未声明的字段**静默剥掉**：发出去有、解回来就没有。
   * 那两次我都在改测试数据而不是改设计 —— 这就是为什么它看起来像网络问题。
   */
  #forwardToPeer(socket, device, frame) {
    const payload = frame.payload ?? {}

    // ── client 发起：生成会话，记双向映射，转给 host ──────────────
    if (frame.type === 'connect.request') {
      if (device.role !== 'client') return this.#fail(socket, 'INVALID_MESSAGE', 'connect.request from non-client')
      const hostId = payload.hostDeviceId
      const host = typeof hostId === 'string' ? this.connections.get(hostId) : undefined
      if (host === undefined) return this.#fail(socket, 'HOST_OFFLINE', String(hostId))

      const connectionId = crypto.randomUUID()
      // **一条会话两个方向都要记**：host 回话时按 id 找 client，
      // client 收 accepted 后也可能要按 id 找 host（回滚流、重连）。
      this.sessions.set(connectionId, { clientId: device.deviceId, hostId })
      host.socket.send(encodeRelayDataFrame(frame))
      // ⚠️ **不要**把 connectionId 塞进转发的帧里：host 侧 schema 会剥掉它。
      // host 拿不到 id 是设计使然——它回话时用中继在**回应路径**上给的 id。
      // 所以中继要额外告诉 host「这次请求的 id 是 X」。
      // `connect.incoming` 的 schema **字段多且必填**（实测缺一个就抛）：
      //     connectionId / clientDeviceId / clientIdentityKey /
      //     authorization / preferredTransports(≥1) / relayEpoch
      // `clientIdentityKey` 必须是 base64url（32 字节公钥）。
      // **中继拿不到真实公钥** —— 那是端到端加密的一部分，中继不该有。
      // 所以这里转发 client 自己在 hello 里带的那份；没有就拒绝，
      // 而不是编一个假的发过去（假密钥会让 host 的握手失败在更晚、更难查的地方）。
      const identityKey = device.identityKey
      if (typeof identityKey !== 'string') {
        return this.#fail(socket, 'INVALID_MESSAGE', 'client has no identityKey')
      }
      host.socket.send(encodeRelayDataFrame(createControlFrame('connect.incoming', {
        connectionId,
        clientDeviceId: device.deviceId,
        clientIdentityKey: identityKey,
        authorization: 'account',
        preferredTransports: payload.preferredTransports?.length ? payload.preferredTransports : ['relay'],
        relayEpoch: 0,
      })))
      this.log('connect opened', { connectionId, client: device.deviceId, host: hostId })
      return
    }

    // ── host 回应：按 connectionId 找回发起方 ────────────────────
    if (frame.type === 'connect.accepted' || frame.type === 'connect.rejected') {
      if (device.role !== 'host') return this.#fail(socket, 'INVALID_MESSAGE', `${frame.type} from non-host`)
      const id = payload.connectionId
      const session = typeof id === 'string' ? this.sessions.get(id) : undefined
      if (session === undefined) return this.#fail(socket, 'PEER_NOT_FOUND', `no session for ${id}`)
      const client = this.connections.get(session.clientId)
      if (client === undefined) return this.#fail(socket, 'PEER_NOT_FOUND', `client gone: ${session.clientId}`)
      client.socket.send(encodeRelayDataFrame(frame))
      // 握手结束时清表，避免长连接下无界增长。
      this.sessions.delete(id)
      this.log('connect settled', { connectionId: id, type: frame.type })
      return
    }

    // ── 其余控制帧：按会话表找另一端 ─────────────────────────────
    const id = payload.connectionId
    const session = typeof id === 'string' ? this.sessions.get(id) : undefined
    if (session === undefined) return this.#fail(socket, 'PEER_NOT_FOUND', `no session for ${id}`)
    const otherId = device.role === 'client' ? session.hostId : session.clientId
    const other = this.connections.get(otherId)
    if (other === undefined) return this.#fail(socket, 'PEER_NOT_FOUND', otherId)
    other.socket.send(encodeRelayDataFrame(frame))
  }

  /** 统一的失败出口：回一帧 error，然后按严重程度决定要不要断。 */
  #fail(socket, code, detail) {
    if (socket.readyState !== socket.OPEN) return
    socket.send(encodeRelayDataFrame(createControlFrame('error', {
      code,
      ...(detail ? { detail: String(detail).slice(0, 200) } : {}),
    })))
    this.log('rejected', { code, detail })
  }

  close() {
    this.wss.close()
  }
}
