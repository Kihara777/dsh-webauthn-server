/**
 * WebSocket 测试的共用工具 —— 把握手、收帧、建链都封成一句话。
 *
 * 每个测试文件重复写一遍 join/next 是浪费，而且**重复的代码会各自漂**：
 * 一个文件里改了超时，另一个没改，于是同一个行为在两处测得不一样。
 */
import WebSocket from 'ws'
import {
  createControlFrame,
  encodeRelayDataFrame,
  decodeRelayDataFrame,
} from '@dsh-remote/protocol'

/** 一段合法的 32 字节公钥（base64url）。协议要求 `[A-Za-z0-9_-]{43}`。 */
export const IDENTITY_KEY = Buffer.alloc(32, 7).toString('base64url')

/** 登录 → 登记 → 连 WS → hello → 等 hello.ack。 */
export async function join(harness, deviceId, role, { capabilities = [] } = {}) {
  const loginRes = await fetch(`${harness.base}/api/webauthn/login/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'probe@local.test', password: 'probe-only-local-2026' }),
  })
  const login = await loginRes.json()

  const regRes = await fetch(`${harness.base}/api/webauthn/devices`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${login.token}` },
    body: JSON.stringify({
      v: 1,
      device: { deviceId, name: deviceId, role, platform: 'linux', identityKey: IDENTITY_KEY },
    }),
  })
  const reg = await regRes.json()

  const ws = new WebSocket(harness.ws)
  // **先挂队列，再等 hello.ack** —— 而且 hello.ack 要**从队列里取**。
  //
  // 第一版这里另挂了一个临时监听器等 hello.ack，同时 `attach` 也在收同一帧：
  // 两者竞争，于是 `join()` 返回后队列里可能还躺着一个 hello.ack，
  // 后面第一个 `next()` 就取到了它 —— 测试以为「收到的是 connect.request」，
  // 实际拿到的是 hello.ack。**表现是建链永远等不到第二帧。**
  attach(ws)
  await new Promise((resolve, reject) => {
    ws.on('open', () => {
      ws.send(encodeRelayDataFrame(createControlFrame('hello', {
        accessToken: reg.accessToken, deviceId, role, protocols: [1], capabilities,
      })))
      // **open 之后立刻 resolve**，不等 ack —— ack 由下面的 `next()` 取。
      resolve()
    })
    ws.on('error', reject)
    setTimeout(() => reject(new Error(`${deviceId}: WebSocket open 超时`)), 5000)
  })
  const ack = await next(ws, 5000)
  if (ack?.type !== 'hello.ack') {
    throw new Error(`${deviceId}: 期望 hello.ack，收到 ${ack?.type ?? '超时'}`)
  }
  // **把 ack 挂到 socket 上**：有些测试要断言它的内容（比如能力声明），
  // 而它在 join 里就被消费掉了。挂一份副本，不改变 join 的签名。
  ws.helloAck = ack
  return ws
}

/**
 * 帧队列 —— **每个 socket 一个**。
 *
 * ## 为什么必须有队列
 *
 * 第一版 `next()` 是「现挂一个监听器、收一帧就摘」。那在**两帧连着到**时丢帧：
 * 监听器只在 `next()` 被调用的那一刻之后才生效，而中继常常一次推两帧
 * （`connect.request` 紧跟 `connect.incoming`）。
 *
 * 症状极难查：「host 收到 connect.request 了，但没收到 connect.incoming」，
 * 日志里连接明明建立了、也没有报错。**我在这上面花了一个小时。**
 *
 * 改成：socket 一打开就挂一个常驻监听，把帧推进队列；`next()` 只从队列取。
 * 这样到达顺序与消费顺序解耦，丢帧不可能发生。
 */
const queues = new WeakMap()

function ensureQueue(ws) {
  let q = queues.get(ws)
  if (q !== undefined) return q
  q = { frames: [], waiters: [] }
  ws.on('message', (d) => {
    const frame = decodeRelayDataFrame(d.toString())
    const waiter = q.waiters.shift()
    if (waiter !== undefined) waiter(frame)
    else q.frames.push(frame)
  })
  queues.set(ws, q)
  return q
}

/**
 * **必须在 socket 创建后立刻调用**，把队列挂上去。
 *
 * 单元测试暴露的真缺陷：第一版 `ensureQueue` 在 `next()` 里才执行，
 * 于是「服务器先推、测试后取」的帧全丢了 —— 而那**正是最常见的时序**
 * （中继一次推 `connect.request` + `connect.incoming` 两帧）。
 *
 * 现在 `join()` 会自动调它；手工创建的 socket 必须自己调，
 * 否则 `next()` 之前到达的帧就是空气。
 */
export function attach(ws) {
  ensureQueue(ws)
  return ws
}

/** 收下一帧（超时返回 null，而不是永远挂着）。**按到达顺序，不丢帧。** */
export function next(ws, ms = 1200) {
  const q = ensureQueue(ws)
  const queued = q.frames.shift()
  if (queued !== undefined) return Promise.resolve(queued)
  return new Promise((resolve) => {
    let done = false
    const waiter = (frame) => { if (!done) { done = true; resolve(frame) } }
    q.waiters.push(waiter)
    setTimeout(() => {
      if (done) return
      done = true
      const index = q.waiters.indexOf(waiter)
      if (index >= 0) q.waiters.splice(index, 1)
      resolve(null)
    }, ms)
  })
}

export const send = (ws, type, payload) =>
  ws.send(encodeRelayDataFrame(createControlFrame(type, payload)))

/** host + client 建链到 `ready`，返回 `{ host, client, connectionId }`。 */
export async function establishedLink(harness, hostId, clientId, { transports = ['p2p', 'relay'] } = {}) {
  const host = await join(harness, hostId, 'host')
  const client = await join(harness, clientId, 'client')

  send(client, 'connect.request', {
    hostDeviceId: hostId, preferredTransports: transports, capabilities: [],
  })
  // **host 只收到 connect.incoming**（2026-11-29 起，client 的请求不再原样转发）
  const incoming = await next(host)
  const connectionId = incoming.payload.connectionId

  send(host, 'connect.accepted', { connectionId, capabilities: [] })
  await next(client)

  send(client, 'secure.handshake', { connectionId, targetDeviceId: hostId, step: 1, data: 'AAAA' })
  await next(host)
  send(host, 'secure.handshake', { connectionId, targetDeviceId: clientId, step: 2, data: 'AAAA' })
  await next(client)

  return { host, client, connectionId }
}

export const closeAll = (...sockets) => { for (const ws of sockets) ws.close() }

/** join 时收到的 hello.ack 副本 —— 断言能力声明等字段用。 */
export const ackOf = (ws) => ws.helloAck
