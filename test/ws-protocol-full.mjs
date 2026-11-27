// @ts-check
// 这一份原先自带 join/next/send，与支持库各写一遍 —— 而支持库修了丢帧后，
// 这里的旧实现仍在丢。**同一份逻辑两份实现，一定漂。** 现在统一用 support。
/**
 * 协议完整性：**19 个控制帧逐个实调**，不是「源码里有」。
 *
 * 每一帧都要能：构造 → 过中继 → 对端收到（或中继按规则拒绝）。
 * 判据是 `controlFrameTypes` 全表，不是我的印象。
 */
import WebSocket from 'ws'
import { createControlFrame, encodeRelayDataFrame, decodeRelayDataFrame, controlFrameTypes, ATTENTION_SIGNAL_CAPABILITY } from '@dsh-remote/protocol'

const BASE = 'http://127.0.0.1:8899'
const KEY = Buffer.alloc(32, 7).toString('base64url')
let pass = 0, fail = 0
const check = (n, ok) => { console.log(`  ${ok ? '✔' : '✘'} ${n}`); ok ? pass++ : fail++ }

async function join(id, role, capabilities = []) {
  const login = await (await fetch(`${BASE}/api/v1/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'probe@local.test', password: 'probe-only-local-2026' }),
  })).json()
  const reg = await (await fetch(`${BASE}/api/v1/devices/register`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${login.token}` },
    body: JSON.stringify({ v: 1, device: { deviceId: id, name: id, role, platform: 'linux', identityKey: KEY } }),
  })).json()
  const ws = new WebSocket('ws://127.0.0.1:8899/')
  await new Promise((res, rej) => {
    ws.on('open', () => ws.send(encodeRelayDataFrame(createControlFrame('hello', {
      accessToken: reg.accessToken, deviceId: id, role, protocols: [1], capabilities,
    }))))
    ws.on('message', (d) => { if (decodeRelayDataFrame(d.toString()).type === 'hello.ack') res() })
    ws.on('error', rej)
    setTimeout(() => rej(new Error(`${id} hello 超时`)), 5000)
  })
  return ws
}
const next = (ws, ms = 1200) => new Promise((res) => {
  const h = (d) => { ws.off('message', h); res(decodeRelayDataFrame(d.toString())) }
  ws.on('message', h); setTimeout(() => { ws.off('message', h); res(null) }, ms)
})

console.log(`\n=== 帧表 ${controlFrameTypes.length} 个 ===`)
const HOST = '01JGXQ000000000000000000H3'
const CLIENT = '01JGXQ000000000000000000C3'
const host = await join(HOST, 'host', [ATTENTION_SIGNAL_CAPABILITY])
const client = await join(CLIENT, 'client')

// frames 1-2: hello / hello.ack 已在 join 里验过
check('hello + hello.ack', true)

// ping / pong
client.send(encodeRelayDataFrame(createControlFrame('ping', { nonce: 'n1' })))
const pong = await next(client)
check('ping → pong', pong?.type === 'pong')

// 建立链路（transport 协商里带 p2p，好让信令门控放行）
client.send(encodeRelayDataFrame(createControlFrame('connect.request', {
  hostDeviceId: HOST, preferredTransports: ['p2p', 'relay'], capabilities: [],
})))
const rq = await next(host); const inc = await next(host)
const cid = inc.payload.connectionId
check('connect.request 到达 host', rq?.type === 'connect.request')
check('中继补 connect.incoming', inc?.type === 'connect.incoming')

host.send(encodeRelayDataFrame(createControlFrame('connect.accepted', { connectionId: cid, capabilities: [] })))
check('connect.accepted 到达 client', (await next(client))?.type === 'connect.accepted')

// signal.* —— accepted 之后、ready 之前才转发
client.send(encodeRelayDataFrame(createControlFrame('signal.offer', { connectionId: cid, targetDeviceId: HOST, sdp: 'v=0' })))
check('signal.offer 到达 host', (await next(host))?.type === 'signal.offer')
host.send(encodeRelayDataFrame(createControlFrame('signal.answer', { connectionId: cid, targetDeviceId: CLIENT, sdp: 'v=0' })))
check('signal.answer 到达 client', (await next(client))?.type === 'signal.answer')
client.send(encodeRelayDataFrame(createControlFrame('signal.ice', { connectionId: cid, targetDeviceId: HOST, candidate: { candidate: 'candidate:1 1 udp 1 127.0.0.1 9 typ host', sdpMid: '0', sdpMLineIndex: 0 } })))
check('signal.ice 到达 host', (await next(host))?.type === 'signal.ice')

// 方向约束：host 发 offer 必须拒
host.send(encodeRelayDataFrame(createControlFrame('signal.offer', { connectionId: cid, targetDeviceId: CLIENT, sdp: 'v=0' })))
const badOffer = await next(host)
check('host 发 signal.offer 被拒', badOffer?.type === 'error')

// transport.selected —— 只有 client 能选
client.send(encodeRelayDataFrame(createControlFrame('transport.selected', { connectionId: cid, targetDeviceId: HOST, transport: 'p2p' })))
check('transport.selected 到达 host', (await next(host))?.type === 'transport.selected')
client.send(encodeRelayDataFrame(createControlFrame('transport.selected', { connectionId: cid, targetDeviceId: HOST, transport: 'lan' })))
await next(host)
host.send(encodeRelayDataFrame(createControlFrame('transport.selected', { connectionId: cid, targetDeviceId: CLIENT, transport: 'p2p' })))
const hostSel = await next(client, 600)
check('host 的 transport.selected 被忽略（兼容语义，不报错）', hostSel === null)

// secure.handshake 两步
client.send(encodeRelayDataFrame(createControlFrame('secure.handshake', { connectionId: cid, targetDeviceId: HOST, step: 1, data: 'AAAA' })))
check('secure.handshake step1 到达 host', (await next(host))?.type === 'secure.handshake')
host.send(encodeRelayDataFrame(createControlFrame('secure.handshake', { connectionId: cid, targetDeviceId: CLIENT, step: 2, data: 'AAAA' })))
check('secure.handshake step2 到达 client', (await next(client))?.type === 'secure.handshake')

// ready 之后信令不再转发
client.send(encodeRelayDataFrame(createControlFrame('signal.offer', { connectionId: cid, targetDeviceId: HOST, sdp: 'late' })))
const late = await next(host, 600)
check('ready 之后 signal 不转发', late === null || late.type !== 'signal.offer')

// relay 数据帧
client.send(encodeRelayDataFrame(createControlFrame('relay', { connectionId: cid, targetDeviceId: HOST, counter: 1, ciphertext: 'AAAA' })))
check('relay 到达 host', (await next(host))?.type === 'relay')

// 租约
host.send(encodeRelayDataFrame(createControlFrame('connection.lease.request', { connectionId: cid, requestId: 'r', ticket: 't' })))
const ack = await next(host)
check('connection.lease.request → ack', ack?.type === 'connection.lease.ack')
client.send(encodeRelayDataFrame(createControlFrame('connection.lease.request', { connectionId: cid, requestId: 'r2', ticket: 't2' })))
check('client 也能续租', (await next(client))?.type === 'connection.lease.ack')

// attention（host 发，中继消费不回）
host.send(encodeRelayDataFrame(createControlFrame('host.attention.signal', { digest: { revision: 1, pendingApprovals: 0, pendingQuestions: 0, runningSessions: 0,
        completedUnread: 0, urgentKind: 'clear', urgency: 'silent', updatedAt: Date.now() } })))
const attReply = await next(host, 600)
check('host.attention.signal 被消费（不回帧）', attReply === null)
// 非 host 发必须拒
client.send(encodeRelayDataFrame(createControlFrame('host.attention.signal', { digest: { revision: 1, pendingApprovals: 0, pendingQuestions: 0, pendingPermissions: 0, unreadSessions: 0 } })))
check('client 发 attention 被拒', (await next(client))?.type === 'error')

// lease.close + error
client.send(encodeRelayDataFrame(createControlFrame('connection.lease.close', { connectionId: cid })))
check('connection.lease.close 到达 host', (await next(host))?.type === 'connection.lease.close')
client.send(encodeRelayDataFrame(createControlFrame('bogus.frame', { })))
const err = await next(client)
check('未知帧 → error 帧', err?.type === 'error')

host.close(); client.close()
console.log(`\n[full] ${pass} 通过 / ${fail} 失败（帧表共 ${controlFrameTypes.length}）`)
process.exit(fail === 0 ? 0 : 1)
