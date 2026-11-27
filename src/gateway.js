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
  WEBRTC_LEASE_MS,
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
      // **这四条必须在这张表里**（2026-11-27）：我只把状态机写进了
      // `#forwardToPeer`，却忘了入口层也要放行 —— 于是握手帧全被
      // `UNSUPPORTED_MESSAGE` 挡在门外，而下游逻辑根本没被调用。
      // 症状是「状态机测试 4 项失败」，但错误信息只说「不支持」，
      // **看起来像没实现，其实是没接通。**
      case 'secure.handshake':
      case 'relay':
      case 'transport.selected':
        return this.#forwardToPeer(socket, device, frame)
      // **租约由中继自己答，不转发**：它是「这条隧道还活着」的心跳，
      // 对端不需要知道。见 `#onLeaseRequest`。
      //
      // ⚠️ 上一次改这里时，我把 `return this.#forwardToPeer(...)` 连同上面
      // 那串 case 一起吞掉了 —— `switch` 的 fallthrough 让
      // `secure.handshake` / `relay` / `connect.request` **全部**掉进 lease 分支。
      // 症状是「connect.request 都收不到」，看起来像转发坏了。
      // **给 case 串加分支时，先确认上一个 return 还在。**
      case 'connection.lease.request':
        return this.#onLeaseRequest(socket, device, frame)
      case 'connection.lease.close':
        return this.#onLeaseClose(socket, device, frame)
      // `signal.*` 是前缀匹配，switch 写不出来，单独判。
      default: {
        if (frame.type.startsWith('signal.')) return this.#forwardToPeer(socket, device, frame)
        // **认识的 envelope、但中继不处理**：明确回 error，不静默丢。
        // 静默丢会让对端一直等一个永不到来的响应。
        return this.#fail(socket, 'UNSUPPORTED_MESSAGE', frame.type)
      }
    }
  }

  /**
   * 转发控制帧 —— 按**连接状态机**。
   *
   * ## 状态机（照上游 `apps/server/src/gateway.ts`）
   *
   *     connect.request              → pending
   *     connect.accepted             → accepted
   *     secure.handshake step=1（client） → handshake
   *     secure.handshake step=2（host）   → ready
   *     relay                        → **只在 ready 时转**，且 counter 单调递增
   *
   * **顺序不能省**：链路上每一帧都在推进或确认某个阶段，中继是唯一能看见
   * 两侧状态的地方。少了 stage 检查，等于允许「没握手就发数据」——
   * 而端到端加密的安全性正建立在「未握手的字节不转发」上。
   *
   * ## 字段名全来自 schema
   *
   *     secure.handshake   { connectionId, targetDeviceId, step, data }
   *     relay              { connectionId, targetDeviceId, counter, ciphertext }
   *     transport.selected { connectionId, targetDeviceId, transport, turnNode }
   *
   * **每个转发帧都自带 `targetDeviceId`** —— 中继不需要自己找对端，
   * 它只需**验证**这个字段与记录一致（防伪造目标）。
   * 这比「中继自己猜该给谁」安全得多。
   */
  #forwardToPeer(socket, device, frame) {
    const payload = frame.payload ?? {}

    // ── 建立连接：生成会话，记双向映射，补 connect.incoming ──────
    if (frame.type === 'connect.request') {
      if (device.role !== 'client') return this.#fail(socket, 'INVALID_MESSAGE', 'connect.request from non-client')
      const hostId = payload.hostDeviceId
      const host = typeof hostId === 'string' ? this.connections.get(hostId) : undefined
      if (host === undefined) return this.#fail(socket, 'HOST_OFFLINE', String(hostId))

      const connectionId = crypto.randomUUID()
      this.sessions.set(connectionId, {
        clientId: device.deviceId,
        hostId,
        stage: 'pending',
        // **每端独立的 relay 计数器**：两端各自单调递增，中继分别记。
        counters: new Map(),
      })
      host.socket.send(encodeRelayDataFrame(frame))
      // `connect.incoming` 的 schema 字段多且必填；`clientIdentityKey`
      // **来自设备登记记录**（hello 的 schema 会剥掉这个字段）。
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

    // ── host 回应 ────────────────────────────────────────────────
    if (frame.type === 'connect.accepted' || frame.type === 'connect.rejected') {
      if (device.role !== 'host') return this.#fail(socket, 'INVALID_MESSAGE', `${frame.type} from non-host`)
      const id = payload.connectionId
      const link = typeof id === 'string' ? this.sessions.get(id) : undefined
      if (link === undefined) return this.#fail(socket, 'PEER_NOT_FOUND', `no session for ${id}`)
      const client = this.connections.get(link.clientId)
      if (client === undefined) return this.#fail(socket, 'PEER_NOT_FOUND', `client gone: ${link.clientId}`)
      client.socket.send(encodeRelayDataFrame(frame))
      if (frame.type === 'connect.accepted') link.stage = 'accepted'
      else this.sessions.delete(id) // 拒绝即结束，没有后续
      this.log('connect settled', { connectionId: id, type: frame.type, stage: link.stage })
      return
    }

    // ── 以下都需要一条已建立的链路 ───────────────────────────────
    const id = payload.connectionId
    const link = typeof id === 'string' ? this.sessions.get(id) : undefined
    if (link === undefined) return this.#fail(socket, 'PEER_NOT_FOUND', `no session for ${id}`)

    const otherId = device.role === 'client' ? link.hostId : link.clientId
    const other = this.connections.get(otherId)
    if (other === undefined) return this.#fail(socket, 'PEER_NOT_FOUND', otherId)

    // **验目标**：转发帧自带 `targetDeviceId`，它必须真的是另一端。
    // 不自验的话，一个被攻破的 client 可以把帧指向任意设备。
    if (payload.targetDeviceId !== undefined && payload.targetDeviceId !== otherId) {
      return this.#fail(socket, 'CONNECTION_NOT_FOUND', 'target mismatch')
    }

    // ── 握手推进 ────────────────────────────────────────────────
    if (frame.type === 'secure.handshake') {
      const step = payload.step
      // 顺序是有意义的：client 的 step 1 只能在 accepted 之后，
      // host 的 step 2 只能在 handshake 之后。**乱了就整条链路作废。**
      if (step === 1 && device.role === 'client' && link.stage === 'accepted') link.stage = 'handshake'
      else if (step === 2 && device.role === 'host' && link.stage === 'handshake') link.stage = 'ready'
      else return this.#fail(socket, 'INVALID_MESSAGE', `handshake step ${step} in stage ${link.stage}`)
      other.socket.send(encodeRelayDataFrame(frame))
      this.log('handshake', { connectionId: id, step, stage: link.stage })
      return
    }

    // ── transport 选择 / WebRTC 信令：原样转，不解释 ──────────────
    if (frame.type === 'transport.selected' || frame.type.startsWith('signal.')) {
      other.socket.send(encodeRelayDataFrame(frame))
      return
    }

    // ── 数据帧：**只在 ready 之后**，且计数器单调 ─────────────────
    if (frame.type === 'relay') {
      if (link.stage !== 'ready') return this.#fail(socket, 'INVALID_MESSAGE', `relay in stage ${link.stage}`)
      const counter = payload.counter
      const previous = link.counters.get(device.deviceId) ?? -1
      // **单调递增是防重放**：同一 counter 再来一次就是攻击或严重 bug，直接拒。
      if (typeof counter !== 'number' || counter <= previous) {
        return this.#fail(socket, 'INVALID_MESSAGE', `counter ${counter} <= ${previous}`)
      }
      link.counters.set(device.deviceId, counter)
      other.socket.send(encodeRelayDataFrame(frame))
      return
    }

    return this.#fail(socket, 'UNSUPPORTED_MESSAGE', frame.type)
  }

  /**
   * 会话租约续期 —— **中继自己答，不转发**。
   *
   * Host 侧（`packages/plugin/src/server-connection.ts:953`）定期发
   * `connection.lease.request { connectionId, requestId, ticket }`，
   * 等 `connection.lease.ack { …, leaseMs }`。
   *
   * **不回 ack 的后果是明确的**：那边 `dropTunnel(…, 'CONNECTION_FAILED')`。
   * 也就是说，一个不改租约的中继会让隧道每 5 分钟断一次，
   * 而日志里只会看到「连接失败」—— 又是一个「看起来像网络」的形状。
   *
   * `leaseMs` 必须是 `WEBRTC_LEASE_MS`（协议里是 `z.literal(300_000)`），
   * **不能自己挑一个好看的数**：写成 60000 会让 schema 校验失败。
   */
  #onLeaseRequest(socket, device, frame) {
    // **两侧都要能续**（2026-11-27 修）：`ControlLease` 在 host 与 client
    // **各自**握手完成时都 start（见 `server-connection.ts:955`
    // `tunnel.lease.start()` 在两个角色里都走）。我第一版只让 host 续，
    // 于是 client 一续期就被 `MEMBERSHIP_REQUIRED` 打回。
    const { connectionId, requestId, ticket } = frame.payload ?? {}
    const link = typeof connectionId === 'string' ? this.sessions.get(connectionId) : undefined
    if (link === undefined) return this.#fail(socket, 'PEER_NOT_FOUND', String(connectionId))
    // **ticket 原样回**：它是调用方给这次续期起的名字，中继不解释它。
    socket.send(encodeRelayDataFrame(createControlFrame('connection.lease.ack', {
      connectionId, requestId, ticket, leaseMs: WEBRTC_LEASE_MS,
    })))
    this.log('lease renewed', { connectionId })
  }

  /** 主动关掉一条会话。任何一侧都能发；关掉后两端都该知道。 */
  #onLeaseClose(socket, device, frame) {
    const connectionId = frame.payload?.connectionId
    const link = typeof connectionId === 'string' ? this.sessions.get(connectionId) : undefined
    if (link === undefined) return this.#fail(socket, 'PEER_NOT_FOUND', String(connectionId))
    const otherId = device.role === 'client' ? link.hostId : link.clientId
    const other = this.connections.get(otherId)
    // **先通知对面，再删表**：对面需要知道「不是网络抖，是有人关了」。
    other?.socket.send(encodeRelayDataFrame(frame))
    this.sessions.delete(connectionId)
    this.log('connect closed', { connectionId, by: device.deviceId })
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
