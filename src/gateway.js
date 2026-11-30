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

/**
 * ## client 身份扩展（2026-11-29，三端同版本才生效）
 *
 * host 需要知道「这个 client 有资格连我吗」，而不是只信中继一句话。
 * 所以中继把 client 登录时那次 WebAuthn assertion **转给 host**，
 * 由 host 用自己凭据库里的公钥复验一遍。
 *
 * ## 为什么走能力协商而不是无条件带
 *
 * 两端都报了能力，中继才带这个字段 —— **旧端不会被这一扩展打断**，
 * 因为它根本没见过这个字段。而 schema 会剥掉它不认识的字段，
 * 所以旧端甚至不会「以为自己收到了什么」。
 *
 * ## 为什么不算违反零存储
 *
 * client 登录时 assertion 必然经过中继（中继要验证它）。
 * **它早就经过了，只是没存。** 转给 host 不增加泄漏面，
 * 只是把「中继说了算」变成「中继说 + host 自己验一遍」。
 */
export const CLIENT_ASSERTION_CAPABILITY = 'client-assertion.v1'
import { readFileSync } from 'node:fs'

/** 本中继的版本号，从 package.json 读 —— 别手写，手写的一定会漂。 */
const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
/** 心跳间隔。30 秒是移动网络下的常用值：够频繁以早发现断线，又不至于耗电。 */
const HEARTBEAT_INTERVAL_MS = 30_000
import {
  createControlFrame,
  decodeControlFrame,
  decodeRelayDataFrame,
  encodeRelayDataFrame,
  MAX_RELAY_FRAME_BYTES,
  MAX_CONTROL_FRAME_BYTES,
  PROTOCOL_VERSION,
  HELLO_TIMEOUT_MS,
  WEBRTC_LEASE_MS,
  MAX_ICE_CANDIDATES_PER_CONNECTION,
  ATTENTION_SIGNAL_CAPABILITY,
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
  constructor({ httpServer, authenticateAccessToken, activeCredentials, isCredentialUsable, serverCapabilities = [], log = () => {}, path = '/', helloTimeoutMs } = {}) {
    this.authenticateAccessToken = authenticateAccessToken
    /** 中继自己的能力 —— **由部署配置决定**，不是写死的常量。 */
    this.serverCapabilities = serverCapabilities
    /**
     * 「哪把钥匙正在被用」的运行态。**可选** —— 不传时连接照常工作，
     * 只是管理界面看不到「正在使用」（测试里也用它验证「不传不炸」）。
     */
    this.activeCredentials = activeCredentials
    /**
     * 可选：`(credentialId) => boolean`。返回 false 时拒绝连接。
     * 不注入时不做这道检查（测试与纯网关场景）。
     */
    this.isCredentialUsable = isCredentialUsable
    /** 首帧超时。默认取协议常量；测试里注入更短的值来验「不鉴权就断开」。 */
    this.helloTimeoutMs = helloTimeoutMs ?? AWAIT_HELLO_MS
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
    /** deviceId → 最新 digest.revision。`/devices` 读它，避免提供过期计数。 */
    this.attention = new Map()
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
    }, this.helloTimeoutMs)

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
      // **必须兜住异常**（2026-11-27）： 里任何一次抛错
      // 原先都会冒到 ws 的事件循环被静默吞掉 —— 症状是「帧发出去了、对端没收到」，
      // 而日志里什么都没有。**这正是我花了一个小时找不到 incoming 的原因。**
      try {
        this.#onFrame(socket, device, frame)
      } catch (error) {
        this.log('frame handling threw', { type: frame.type, message: String(error?.message ?? error) })
        this.#fail(socket, 'INTERNAL', frame.type)
      }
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
      // **无论是不是当前那条，都要注销** —— 重连时旧连接也在跑，
      // 只注销「当前那条」会让旧 socket 的凭据永远标着「在用」。
      this.activeCredentials?.detach(device.credentialId, socket)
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
    // **待激活的凭据不能连**（2026-11-28）。
    //
    // 这是「绑定的最后一道人工闸」在连接侧的落点：拿到 token 不等于能连，
    // 那把钥匙还必须已经在 host 面板上被启用过。
    //
    // 判据由调用方注入（`isCredentialUsable`），因为 gateway 不该知道
    // 凭据库长什么样 —— 它只该问「这个 id 现在能用吗」。
    if (device.credentialId !== undefined && this.isCredentialUsable !== undefined) {
      if (!this.isCredentialUsable(device.credentialId)) {
        // **用 AUTH_INVALID 而不是新码**：待激活的状态不该让客户端看出
        // 「这把钥匙存在，只是还没启用」—— 那是一条信息。
        this.#fail(socket, 'AUTH_INVALID')
        return undefined
      }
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
      // 这条连接用的是哪把 passkey。**来自 accessToken 记录**，
      // 同样塞不进 hello —— 见 account-tokens.js 的文件头。
      credentialId: device.credentialId,
      // **能力协商结果要塞进记录**：attention 的门控要用它。
      capabilities: Array.isArray(payload.capabilities) ? payload.capabilities : [],
      // **client 的身份断言**（2026-11-29）：它登录时那次 WebAuthn 的结果。
      // 中继验过连接本身（accessToken），而这份断言是给 **host** 用的 ——
      // host 拿它去复验「这个 client 确实持有那把钥匙的私钥」。
      //
      // **只活在这条连接里**：连接一断，记录就没了。不落盘、不进数据库。
      ...(typeof payload.assertion === 'object' && payload.assertion !== null
        ? { assertion: payload.assertion }
        : {}),
    }
    this.connections.set(device.deviceId, record)
    // **登记「这把钥匙正在被用」** —— credentialId 来自 accessToken 记录
    // （passkey 登录时写进去的）。密码登录的 token 没有它，于是不登记。
    this.activeCredentials?.attach(device.credentialId, device.deviceId, socket)
    // **hello.ack 有六个必填字段**（2026-11-29 修）。
    //
    // 原来只发了 `{ protocols: [1] }` —— 连字段名都不对。
    // 而 `createControlFrame` **不校验发出的帧**（只校验收到的），
    // 于是我们一直在给客户端发一个形状不合法的 ack，
    // 而症状是客户端读 `serverVersion` 得到 undefined。
    socket.send(encodeRelayDataFrame(createControlFrame('hello.ack', {
      protocol: PROTOCOL_VERSION,
      // 我们自己的版本号。**不该假装是上游的** —— 出问题时这行日志能分清是谁。
      serverVersion: `dsh-passkey-remote/${VERSION}`,
      // 这条连接的唯一标识。客户端用它区分重连与会话。
      connectionSessionId: crypto.randomUUID(),
      // 心跳间隔：客户端据此决定多久发一次 ping。
      heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
      maxControlFrameBytes: MAX_CONTROL_FRAME_BYTES,
      maxRelayFrameBytes: MAX_RELAY_FRAME_BYTES,
      // **中继自己的能力也走能力协商**（2026-11-30）。
      //
      // 客户端据此决定「自动登录」这个复选框能不能勾 ——
      // 而它**取决于部署配置**（有没有开持久化），不是代码里的常量。
      // 所以能力表由构造方注入，而不是这里写死。
      ...(this.serverCapabilities.length === 0 ? {} : { capabilities: this.serverCapabilities }),
    })))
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
        return this.#forwardToPeer(socket, device, frame)
      // 传输选择有协商门控，不能直接进通用转发。
      case 'transport.selected':
        return this.#forwardTransportSelected(socket, device, frame)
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
      // **`host.attention.signal` 中继不转发，它消费**（未读计数的推送）。
      case 'host.attention.signal':
        return this.#onAttentionSignal(socket, device, frame)
      // ── WebRTC 信令：三种，靠 SDP / ICE 在两段之间协商直连 ──────
      //
      // **显式列出来而不是只靠 `signal.` 前缀**（2026-11-27）：
      // 前缀匹配能工作，但「源码里搜不到帧名」让核对没法做 ——
      // 我的对表脚本把这三种报成缺失，而它们其实一直在转。
      // **能工作 ≠ 能核对。** 三个名字写在这里，别人才验得了。
      case 'signal.offer':
      case 'signal.answer':
      case 'signal.ice':
        return this.#forwardSignal(socket, device, frame)
      default: {
        // 兜底：协议以后新增 `signal.xxx` 也不至于被当未知帧拒掉。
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
        // **协商到的传输**：信令是否该转发由它决定（纯 relay 时不发 SDP）。
        preferredTransports: payload.preferredTransports ?? ['relay'],
        iceCandidates: 0,
        // **每端独立的 relay 计数器**：两端各自单调递增，中继分别记。
        counters: new Map(),
      })
      // **不要把 client 的 connect.request 原样转给 host**（2026-11-29 修）。
      //
      // 原来这里多发了一份，于是 host 收到**两条**：
      //     connect.request  ← payload 里没有 connectionId（client 那份本来就没有）
      //     connect.incoming ← 我们组装的那条，字段齐全
      //
      // 而 host 侧按协议只认 connect.incoming —— 多出来那条的表现是
      // 「connectionId 是 undefined」，看起来像中继没生成 id。
      //
      // `connect.incoming` 的 schema 字段多且必填；`clientIdentityKey`
      // **来自设备登记记录**（hello 的 schema 会剥掉这个字段）。
      const identityKey = device.identityKey
      if (typeof identityKey !== 'string') {
        return this.#fail(socket, 'INVALID_MESSAGE', 'client has no identityKey')
      }
      // **两端都报了能力才带** —— 旧端不会被这一扩展打断。
      const supportsAssertion = (device.capabilities ?? []).includes(CLIENT_ASSERTION_CAPABILITY)
        && (host.capabilities ?? []).includes(CLIENT_ASSERTION_CAPABILITY)
      // **来自 client 的 hello 记录，不存储**：那份 assertion 是 client
      // 在 hello 里交上来的，中继验过之后只留到这条连接结束。
      const clientAssertion = supportsAssertion ? device.assertion : undefined
      host.socket.send(encodeRelayDataFrame(createControlFrame('connect.incoming', {
        connectionId,
        clientDeviceId: device.deviceId,
        clientIdentityKey: identityKey,
        authorization: 'account',
        preferredTransports: payload.preferredTransports?.length ? payload.preferredTransports : ['relay'],
        relayEpoch: 0,
        ...(clientAssertion === undefined ? {} : { clientAssertion }),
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
   * WebRTC 信令转发 —— **三条门控，缺一条就不是完整实现**。
   *
   * 照上游 `forwardSignal()`：
   *
   *     ① ready 之后不再转发（已经直连了，控制面不该再传信令）
   *     ② 协商里没有任何非 relay 传输时直接返回（纯 relay 链路不需要 SDP）
   *     ③ offer 只能 client 发、answer 只能 host 发
   *     ④ ICE 候选累计不超过 MAX_ICE_CANDIDATES_PER_CONNECTION
   *
   * ② 容易被当成「不转发」而写反：正确的语义是**静默返回**（信令在纯 relay
   * 链路上本来就不该发生），而不是报错——报错会把整条链路拆掉。
   */
  #forwardSignal(socket, device, frame) {
    const payload = frame.payload ?? {}
    const id = payload.connectionId
    const link = typeof id === 'string' ? this.sessions.get(id) : undefined
    if (link === undefined) return this.#fail(socket, 'PEER_NOT_FOUND', `no session for ${id}`)
    const otherId = device.role === 'client' ? link.hostId : link.clientId
    const other = this.connections.get(otherId)
    if (other === undefined) return this.#fail(socket, 'PEER_NOT_FOUND', otherId)

    // ① 已直连，控制面不再传信令
    if (link.stage === 'ready') return
    // ② 纯 relay 链路：静默返回，**不报错**
    if (!(link.preferredTransports ?? []).some((t) => t !== 'relay')) return

    // ③ 方向约束
    if (frame.type === 'signal.offer' && device.role !== 'client') {
      return this.#fail(socket, 'INVALID_MESSAGE', 'signal.offer from non-client')
    }
    if (frame.type === 'signal.answer' && device.role !== 'host') {
      return this.#fail(socket, 'INVALID_MESSAGE', 'signal.answer from non-host')
    }
    // ④ ICE 候选数上限
    if (frame.type === 'signal.ice') {
      link.iceCandidates = (link.iceCandidates ?? 0) + 1
      if (link.iceCandidates > MAX_ICE_CANDIDATES_PER_CONNECTION) {
        return this.#fail(socket, 'INVALID_MESSAGE', 'too many ICE candidates')
      }
    }
    other.socket.send(encodeRelayDataFrame(frame))
  }

  /** 传输选择 —— 只让发起方（client）选；host 的声明忽略（兼容，不是违规）。 */
  #forwardTransportSelected(socket, device, frame) {
    const id = frame.payload?.connectionId
    const link = typeof id === 'string' ? this.sessions.get(id) : undefined
    if (link === undefined) return this.#fail(socket, 'PEER_NOT_FOUND', `no session for ${id}`)
    // 上游明确写着：responder 也可能声明自己的选择，client 会忽略它，
    // **这里忽略是兼容而不是协议违规**——抛错会拆掉整条链路。
    if (device.role !== 'client') return
    const other = this.connections.get(link.hostId)
    if (other === undefined) return this.#fail(socket, 'PEER_NOT_FOUND', link.hostId)
    other.socket.send(encodeRelayDataFrame(frame))
  }

  /**
   * `host.attention.signal` —— 零明文的未读计数广播。
   *
   * 中继**消费**它（更新缓存的 digest），不转发。上游的三条门控：
   *
   *     ① 只有 host 能发
   *     ② 必须协商过 `attention.signal.v1`
   *     ③ `digest.revision` 必须**单调递增**，否则静默忽略
   *
   * ③「静默忽略」是刻意的：这是可丢弃的状态推送，重放或乱序不该拆链路。
   * 与 `relay` 的 counter 不同 —— 那个违反就是不兼容，这个违反只是旧消息。
   */
  #onAttentionSignal(socket, device, frame) {
    if (device.role !== 'host') return this.#fail(socket, 'MEMBERSHIP_REQUIRED', 'attention from non-host')
    if (!(device.capabilities ?? []).includes(ATTENTION_SIGNAL_CAPABILITY)) {
      return this.#fail(socket, 'CAPABILITY_NOT_SUPPORTED', ATTENTION_SIGNAL_CAPABILITY)
    }
    const digest = frame.payload?.digest
    if (digest === undefined || typeof digest.revision !== 'number') {
      return this.#fail(socket, 'INVALID_MESSAGE', 'missing digest')
    }
    const previous = this.attention.get(device.deviceId)
    if (previous !== undefined && digest.revision <= previous) return // ③ 静默忽略
    this.attention.set(device.deviceId, digest.revision)
    this.log('attention digest', { deviceId: device.deviceId, revision: digest.revision })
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

  /**
   * 关掉网关。
   *
   * **必须先结束已打开的连接**（2026-11-28 实测）：
   * `wss.close()` 只是停止接受新连接，**已建立的 socket 还开着**，
   * 于是 `httpServer.close()` 永远等不到「所有连接结束」而挂住。
   *
   * 在测试里这个症状是「断言早过了、测试却超时」—— 因为卡在 `finally`
   * 的 `harness.close()` 上，而不是被测逻辑本身。
   */
  /**
   * 这个设备现在连着吗。
   *
   * **只读**：查询方（REST 端点）不该能改连接表。
   * 而在线状态的唯一真相在这里 —— `devices` 表里登记过的设备
   * 可能早就掉线了。
   */
  connectionsHas(deviceId) {
    return this.connections.has(deviceId)
  }

  close() {
    for (const client of this.wss.clients) {
      try {
        // 1001 = going away，语义正好：**服务端要关了**，不是异常断线。
        client.close(1001, 'SERVER_SHUTDOWN')
      } catch {
        // 已经关掉的连接不该让整个关闭流程失败。
      }
    }
    this.wss.close()
  }
}
