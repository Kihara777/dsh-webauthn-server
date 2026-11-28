/**
 * 集成测试：连接状态机的完整迁移与拒绝条件。
 *
 * 与原 `ws-state-machine.mjs` 的区别：**它跑在 `node:test` 里、自带 harness**
 * （随机端口、独立状态），不需要「先起一个常驻服务」这个前提。
 *
 * 判据从上游 `apps/server/src/gateway.ts` 抄来，不是我的印象。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHarness } from './support/harness.js'
import { join, next, send, establishedLink, closeAll } from './support/ws.js'

// **ciphertext 必须是规范 base64url（无填充）**，协议 schema 会拒掉别的写法。
// 我第一版随手写 'AAAA' —— 它恰好合法；写 'C' 就抛。**所以常量统一。**
const CIPHER = Buffer.from('test-ciphertext').toString('base64url')

let harness
before(async () => { harness = await createHarness() })
after(async () => { await harness.close() })

const HOST = '01JGXQ000000000000000000X1'
const CLIENT = '01JGXQ000000000000000000X2'

/** 建一条 pending 状态的链路，返回 id 与两个 socket。 */
async function pendingLink(h, hostId, clientId, transports = ['p2p', 'relay']) {
  const host = await join(h, hostId, 'host')
  const client = await join(h, clientId, 'client')
  send(client, 'connect.request', {
    hostDeviceId: hostId, preferredTransports: transports, capabilities: [],
  })
  // **host 只收到 connect.incoming**（2026-11-29 起，client 的请求不再原样转发）
  const incoming = await next(host)
  return { host, client, connectionId: incoming.payload.connectionId }
}

test('pending 阶段 relay 被拒', async () => {
  const h = await createHarness()
  try {
    const { host, client, connectionId } = await pendingLink(h, HOST, CLIENT)
    send(host, 'relay', { connectionId, targetDeviceId: CLIENT, counter: 0, ciphertext: CIPHER })
    const err = await next(host)
    assert.equal(err?.type, 'error')
    // **这一条是端到端加密的底线**：未握手的字节不得转发。
    assert.match(err.payload.detail ?? '', /pending/)
    closeAll(host, client)
  } finally { await h.close() }
})

test('accepted 之后、handshake 之前 relay 仍被拒', async () => {
  const h = await createHarness()
  try {
    const { host, client, connectionId } = await pendingLink(h, HOST, CLIENT)
    send(host, 'connect.accepted', { connectionId, capabilities: [] })
    await next(client)
    send(client, 'relay', { connectionId, targetDeviceId: HOST, counter: 0, ciphertext: CIPHER })
    const err = await next(client)
    assert.equal(err?.type, 'error')
    assert.match(err.payload.detail ?? '', /accepted/)
    closeAll(host, client)
  } finally { await h.close() }
})

test('handshake 两步走完才 ready', async () => {
  const h = await createHarness()
  try {
    const { host, client, connectionId } = await establishedLink(h, HOST, CLIENT)
    send(client, 'relay', { connectionId, targetDeviceId: HOST, counter: 0, ciphertext: CIPHER })
    const data = await next(host)
    assert.equal(data?.type, 'relay')
    closeAll(host, client)
  } finally { await h.close() }
})

test('握手顺序错了要被拒（client 发 step 2）', async () => {
  const h = await createHarness()
  try {
    const { host, client, connectionId } = await pendingLink(h, HOST, CLIENT)
    send(host, 'connect.accepted', { connectionId, capabilities: [] })
    await next(client)
    send(client, 'secure.handshake', { connectionId, targetDeviceId: HOST, step: 2, data: 'AAAA' })
    const err = await next(client)
    assert.equal(err?.type, 'error')
    closeAll(host, client)
  } finally { await h.close() }
})

test('counter 必须单调递增：重放被拒', async () => {
  const h = await createHarness()
  try {
    const { host, client, connectionId } = await establishedLink(h, HOST, CLIENT)
    send(client, 'relay', { connectionId, targetDeviceId: HOST, counter: 5, ciphertext: CIPHER })
    await next(host)
    send(client, 'relay', { connectionId, targetDeviceId: HOST, counter: 5, ciphertext: CIPHER })
    const err = await next(client)
    assert.equal(err?.type, 'error')
    // **防重放是加密层的最后一道**：计数重复就是攻击或严重 bug。
    assert.match(err.payload.detail ?? '', /counter/)
    closeAll(host, client)
  } finally { await h.close() }
})

test('counter 回退也被拒（不只是相等）', async () => {
  const h = await createHarness()
  try {
    const { host, client, connectionId } = await establishedLink(h, HOST, CLIENT)
    send(client, 'relay', { connectionId, targetDeviceId: HOST, counter: 9, ciphertext: CIPHER })
    await next(host)
    send(client, 'relay', { connectionId, targetDeviceId: HOST, counter: 3, ciphertext: CIPHER })
    const err = await next(client)
    assert.equal(err?.type, 'error')
    closeAll(host, client)
  } finally { await h.close() }
})

test('两端各自独立计数，不互相影响', async () => {
  const h = await createHarness()
  try {
    const { host, client, connectionId } = await establishedLink(h, HOST, CLIENT)
    send(client, 'relay', { connectionId, targetDeviceId: HOST, counter: 0, ciphertext: CIPHER })
    await next(host)
    // host 从 0 开始是合法的 —— 它是另一个方向的计数空间。
    send(host, 'relay', { connectionId, targetDeviceId: CLIENT, counter: 0, ciphertext: CIPHER })
    const got = await next(client)
    assert.equal(got?.type, 'relay', 'host 的 counter 被 client 的历史影响了')
    closeAll(host, client)
  } finally { await h.close() }
})

test('targetDeviceId 指向第三方被拒', async () => {
  const h = await createHarness()
  try {
    const { host, client, connectionId } = await establishedLink(h, HOST, CLIENT)
    send(client, 'relay', {
      connectionId, targetDeviceId: '01JGXQ000000000000000000ZZ', counter: 1, ciphertext: CIPHER,
    })
    const err = await next(client)
    assert.equal(err?.type, 'error')
    // 不自验目标的话，被攻破的 client 能把帧指向任意设备。
    assert.match(err.payload.detail ?? '', /target/)
    closeAll(host, client)
  } finally { await h.close() }
})

test('ready 之后 signal 不再转发', async () => {
  const h = await createHarness()
  try {
    const { host, client, connectionId } = await establishedLink(h, HOST, CLIENT)
    send(client, 'signal.offer', { connectionId, targetDeviceId: HOST, sdp: 'late' })
    const got = await next(host, 600)
    assert.notEqual(got?.type, 'signal.offer', '直连之后控制面不该再传 SDP')
    closeAll(host, client)
  } finally { await h.close() }
})

test('纯 relay 链路不发 SDP（静默返回，不是报错）', async () => {
  const h = await createHarness()
  try {
    const { host, client, connectionId } = await pendingLink(h, HOST, CLIENT, ['relay'])
    send(host, 'connect.accepted', { connectionId, capabilities: [] })
    await next(client)
    send(client, 'signal.offer', { connectionId, targetDeviceId: HOST, sdp: 'v=0' })
    const got = await next(host, 600)
    // **静默**：信令在纯 relay 链路上本来就不该发生，报错会把链路拆掉。
    assert.notEqual(got?.type, 'signal.offer')
    assert.notEqual(got?.type, 'error', '纯 relay 下发 SDP 不该报错')
    closeAll(host, client)
  } finally { await h.close() }
})

test('ICE 候选超过上限被拒', async () => {
  // ## 上一轮我为什么以为这条测不到
  //
  // 我写了个循环：每发一条 `signal.ice` 就 `await next(client, 300)` 等回帧。
  // 但 **ICE 是转发给 host 的，client 那边根本没有回帧** —— 于是每条都白等
  // 300ms，258 条要几十秒，被 test-timeout 掐掉。**那不是实现有洞，是我在等
  // 一个不该等的东西。**
  //
  // ## 真正的窗口
  //
  // `#forwardSignal` 的门控顺序是：
  //     ① stage === 'ready' → return      ← ready 之后信令全停
  //     ② 纯 relay → return
  //     ③ 方向约束
  //     ④ ICE 计数
  //
  // 所以计数器只在 **accepted 之后、handshake 之前** 累加。
  // 那个窗口本地完全构造得出来 —— 就是不发 secure.handshake 而已。
  const h = await createHarness()
  try {
    const { host, client, connectionId } = await pendingLink(h, HOST, CLIENT)
    send(host, 'connect.accepted', { connectionId, capabilities: [] })
    await next(client)

    const candidate = { candidate: 'c', sdpMid: '0', sdpMLineIndex: 0 }
    const limit = 256 // MAX_ICE_CANDIDATES_PER_CONNECTION
    // **一口气发完，不等回帧**（host 那边也不会回）。
    for (let i = 0; i < limit + 2; i++) {
      send(client, 'signal.ice', { connectionId, targetDeviceId: HOST, candidate })
    }

    // 数 host 收到多少条：应当正好 `limit` 条，之后被拒。
    let forwarded = 0
    for (;;) {
      const frame = await next(host, 600)
      if (frame?.type !== 'signal.ice') break
      forwarded++
    }
    assert.equal(forwarded, limit, `ICE 上限没生效：转发了 ${forwarded} 条（上限 ${limit}）`)

    // 超限的那两条必须回 error 给发送方，**不能静默丢弃** ——
    // 静默丢会让发起方一直等一条永远不来的候选确认。
    let rejected = 0
    for (;;) {
      const frame = await next(client, 400)
      if (frame?.type !== 'error') break
      if (/ICE/i.test(frame.payload.detail ?? '')) rejected++
    }
    assert.equal(rejected, 2, `超限的 2 条应当各回一次 error，实际 ${rejected}`)

    closeAll(host, client)
  } finally { await h.close() }
})

test('租约：中继自己答，不转发给对端', async () => {
  const h = await createHarness()
  try {
    const { host, client, connectionId } = await establishedLink(h, HOST, CLIENT)
    send(host, 'connection.lease.request', { connectionId, requestId: 'r1', ticket: 'tk' })
    const ack = await next(host)
    assert.equal(ack?.type, 'connection.lease.ack')
    assert.equal(ack.payload.leaseMs, 300000)
    assert.equal(ack.payload.ticket, 'tk')
    const leaked = await next(client, 400)
    assert.notEqual(leaked?.type, 'connection.lease.ack', '租约被转发给对端了 —— 它不该被转发')
    closeAll(host, client)
  } finally { await h.close() }
})

test('client 也能续租（两侧都跑 ControlLease）', async () => {
  const h = await createHarness()
  try {
    const { host, client, connectionId } = await establishedLink(h, HOST, CLIENT)
    send(client, 'connection.lease.request', { connectionId, requestId: 'r2', ticket: 'tk2' })
    const ack = await next(client)
    assert.equal(ack?.type, 'connection.lease.ack')
    closeAll(host, client)
  } finally { await h.close() }
})

test('lease.close 通知对端并销毁会话', async () => {
  const h = await createHarness()
  try {
    const { host, client, connectionId } = await establishedLink(h, HOST, CLIENT)
    send(client, 'connection.lease.close', { connectionId })
    const closed = await next(host)
    assert.equal(closed?.type, 'connection.lease.close')
    // 关掉之后同一条会话不能再转发
    send(client, 'relay', { connectionId, targetDeviceId: HOST, counter: 99, ciphertext: CIPHER })
    const err = await next(client)
    assert.equal(err?.type, 'error')
    closeAll(host, client)
  } finally { await h.close() }
})
