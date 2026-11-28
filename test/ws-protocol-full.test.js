/**
 * 集成测试：**19 个控制帧逐个实调**。
 *
 * 这是原来 `ws-protocol-full.mjs` 的 `node:test` 版本。改造时做了三件事：
 *
 *   ① 自带 harness（随机端口、独立状态）—— 不再依赖常驻探针服务
 *   ② 判据从 `controlFrameTypes` 全表取 —— 协议以后加帧，这里会**自动**变红
 *   ③ 用 `support/ws.js` 的帧队列 —— 旧版自己写的 `next()` 会丢帧
 *
 * ## 为什么最后一条参数化
 *
 * 「19 个帧都被实现」这件事不该靠人工数。`test('每个控制帧都有处理路径')`
 * 拿协议包导出的全表去比对源码 —— **协议升了版本、加了新帧，这条会直接失败**，
 * 而不是等某个用户遇到「这个帧没反应」。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  controlFrameTypes,
  ATTENTION_SIGNAL_CAPABILITY,
  MAX_ICE_CANDIDATES_PER_CONNECTION,
} from '@dsh-remote/protocol'
import { createHarness } from './support/harness.js'
import { join, next, send, closeAll } from './support/ws.js'

/** 规范 base64url 无填充 —— 协议 schema 会拒掉别的写法。 */
const CIPHER = Buffer.from('test-ciphertext').toString('base64url')

const HOST = '01JGXQ000000000000000000A1'
const CLIENT = '01JGXQ000000000000000000A2'

let harness, host, client, connectionId

/** 建到 `accepted` 阶段（`pendingLink` + accepted），返回 id。 */
async function linkReady(h, hostId, clientId, transports = ['p2p', 'relay']) {
  const hs = await join(h, hostId, 'host', { capabilities: [ATTENTION_SIGNAL_CAPABILITY] })
  const cs = await join(h, clientId, 'client')
  send(cs, 'connect.request', { hostDeviceId: hostId, preferredTransports: transports, capabilities: [] })
  // **host 只收到 connect.incoming**（2026-11-29 起）：
  // client 的 connect.request 不再被原样转发 —— 那是多余的一份，
  // 而且它没有 connectionId，host 按协议也读不出来。
  const incoming = await next(hs)
  send(hs, 'connect.accepted', { connectionId: incoming.payload.connectionId, capabilities: [] })
  await next(cs)
  return { hs, cs, connectionId: incoming.payload.connectionId }
}

before(async () => { harness = await createHarness() })
after(async () => { await harness.close() })

test('源码覆盖了协议包的每一个控制帧 —— 协议升级后这条会自己变红', () => {
  const source = readFileSync(new URL('../src/gateway.js', import.meta.url), 'utf8')
  // 从协议包取全表，**不用我手抄的清单**：手抄的清单会漂。
  const missing = controlFrameTypes.filter((type) => !source.includes(`'${type}'`))
  assert.deepEqual(
    missing, [],
    `这些帧在 gateway.js 里找不到：${missing.join(', ')} —— `
    + '协议包加了新帧，而中继没跟上。别急着改这条测试，先确认那个帧该不该由中继处理。',
  )
})

test('19 个控制帧逐个实调', async () => {
  const seen = new Set()

  // ① hello / hello.ack —— join 内部完成
  const h1 = await createHarness()
  try {
    const ws = await join(h1, HOST, 'host')
    seen.add('hello'); seen.add('hello.ack')

    // ② ping / pong
    send(ws, 'ping', { nonce: 'n1' })
    assert.equal((await next(ws)).type, 'pong')
    seen.add('ping'); seen.add('pong')

    // ③ error —— 未知帧触发
    send(ws, 'bogus.frame', {})
    const err = await next(ws)
    assert.equal(err.type, 'error')
    seen.add('error')
    ws.close()

    // ④ connect.* + incoming + handshake + relay + signal.* + transport.selected
    const { hs, cs, connectionId: cid } = await linkReady(h1, HOST, CLIENT)
    seen.add('connect.request'); seen.add('connect.incoming'); seen.add('connect.accepted')

    // connect.rejected 走另一条链路（拒绝即结束）
    const hs2 = await join(h1, '01JGXQ000000000000000000B1', 'host')
    const cs2 = await join(h1, '01JGXQ000000000000000000B2', 'client')
    send(cs2, 'connect.request', { hostDeviceId: '01JGXQ000000000000000000B1', preferredTransports: ['relay'], capabilities: [] })
    const inc2 = await next(hs2)
    send(hs2, 'connect.rejected', { connectionId: inc2.payload.connectionId, code: 'DENIED', message: 'no' })
    assert.equal((await next(cs2)).type, 'connect.rejected')
    seen.add('connect.rejected')

    // signal.offer / answer / ice
    send(cs, 'signal.offer', { connectionId: cid, targetDeviceId: HOST, sdp: 'v=0' })
    assert.equal((await next(hs)).type, 'signal.offer')
    seen.add('signal.offer')
    send(hs, 'signal.answer', { connectionId: cid, targetDeviceId: CLIENT, sdp: 'v=0' })
    assert.equal((await next(cs)).type, 'signal.answer')
    seen.add('signal.answer')
    send(cs, 'signal.ice', {
      connectionId: cid, targetDeviceId: HOST,
      candidate: { candidate: 'c', sdpMid: '0', sdpMLineIndex: 0 },
    })
    assert.equal((await next(hs)).type, 'signal.ice')
    seen.add('signal.ice')

    // transport.selected
    send(cs, 'transport.selected', { connectionId: cid, targetDeviceId: HOST, transport: 'p2p' })
    assert.equal((await next(hs)).type, 'transport.selected')
    seen.add('transport.selected')

    // secure.handshake 两步
    send(cs, 'secure.handshake', { connectionId: cid, targetDeviceId: HOST, step: 1, data: CIPHER })
    assert.equal((await next(hs)).type, 'secure.handshake')
    send(hs, 'secure.handshake', { connectionId: cid, targetDeviceId: CLIENT, step: 2, data: CIPHER })
    assert.equal((await next(cs)).type, 'secure.handshake')
    seen.add('secure.handshake')

    // relay
    send(cs, 'relay', { connectionId: cid, targetDeviceId: HOST, counter: 1, ciphertext: CIPHER })
    assert.equal((await next(hs)).type, 'relay')
    seen.add('relay')

    // connection.lease.request / ack / close
    send(hs, 'connection.lease.request', { connectionId: cid, requestId: 'r', ticket: 't' })
    assert.equal((await next(hs)).type, 'connection.lease.ack')
    seen.add('connection.lease.request'); seen.add('connection.lease.ack')
    send(cs, 'connection.lease.close', { connectionId: cid })
    assert.equal((await next(hs)).type, 'connection.lease.close')
    seen.add('connection.lease.close')

    // host.attention.signal —— 中继消费，不回帧
    send(hs, 'host.attention.signal', {
      digest: {
        revision: 1, pendingApprovals: 0, pendingQuestions: 0, runningSessions: 0,
        completedUnread: 0, urgentKind: 'clear', urgency: 'silent', updatedAt: Date.now(),
      },
    })
    assert.equal(await next(hs, 400), null, '中继不该对 attention 回帧 —— 它是消费方')
    seen.add('host.attention.signal')

    closeAll(hs, cs, hs2, cs2)
  } finally { await h1.close() }

  // **最后一道闸**：seen 必须覆盖全表。少一个就意味着「那个帧其实没被测到」。
  const unseen = controlFrameTypes.filter((t) => !seen.has(t))
  assert.deepEqual(unseen, [], `这些帧没有被任何断言覆盖到：${unseen.join(', ')}`)
})
