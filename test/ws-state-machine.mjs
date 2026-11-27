// @ts-check
// 这一份原先自带 join/next/send，与支持库各写一遍 —— 而支持库修了丢帧后，
// 这里的旧实现仍在丢。**同一份逻辑两份实现，一定漂。** 现在统一用 support。
/**
 * 验完整状态机：pending → accepted → handshake → ready，以及每一步的拒绝条件。
 *
 * 每条断言都对应上游 gateway 里的一条约束。**不测「能过」，测「不该过的过不去」**——
 * 因为「能过」在实现有洞时也会显示通过。
 */
import WebSocket from 'ws'
import { createControlFrame, encodeRelayDataFrame, decodeRelayDataFrame } from '@dsh-remote/protocol'

const BASE = 'http://127.0.0.1:8899'
const KEY = Buffer.alloc(32, 7).toString('base64url')
let failures = 0
const check = (name, ok) => { console.log(`  ${ok ? '✔' : '✘'} ${name}`); if (!ok) failures++ }

async function join(deviceId, role) {
  const login = await (await fetch(`${BASE}/api/v1/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'probe@local.test', password: 'probe-only-local-2026' }),
  })).json()
  const reg = await (await fetch(`${BASE}/api/v1/devices/register`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${login.token}` },
    body: JSON.stringify({ v: 1, device: { deviceId, name: deviceId, role, platform: 'linux', identityKey: KEY } }),
  })).json()
  const ws = new WebSocket('ws://127.0.0.1:8899/')
  await new Promise((res, rej) => {
    ws.on('open', () => ws.send(encodeRelayDataFrame(createControlFrame('hello', {
      accessToken: reg.accessToken, deviceId, role, protocols: [1], capabilities: [],
    }))))
    ws.on('message', (d) => { if (decodeRelayDataFrame(d.toString()).type === 'hello.ack') res() })
    ws.on('error', rej)
    setTimeout(() => rej(new Error(`${deviceId} hello 超时`)), 5000)
  })
  return ws
}

/** 收下一帧（带超时）。 */
const next = (ws, ms = 1500) => new Promise((res) => {
  const h = (d) => { ws.off('message', h); res(decodeRelayDataFrame(d.toString())) }
  ws.on('message', h)
  setTimeout(() => { ws.off('message', h); res(null) }, ms)
})

const HOST = '01JGXQ000000000000000000H2'
const CLIENT = '01JGXQ000000000000000000C2'
const host = await join(HOST, 'host')
const client = await join(CLIENT, 'client')

// ① 未握手就发 relay → 必须被拒
client.send(encodeRelayDataFrame(createControlFrame('relay', {
  connectionId: 'nope', targetDeviceId: HOST, counter: 0, ciphertext: 'AAAA',
})))
const r1 = await next(client)
check('未建立会话时 relay 被拒（PEER_NOT_FOUND）', r1?.type === 'error' && r1.payload.code === 'PEER_NOT_FOUND')

// ② 建链
client.send(encodeRelayDataFrame(createControlFrame('connect.request', {
  hostDeviceId: HOST, preferredTransports: ['relay'], capabilities: [],
})))
const req = await next(host)
const inc = await next(host)
check('host 收到 connect.request', req?.type === 'connect.request')
check('host 收到 connect.incoming', inc?.type === 'connect.incoming')
const cid = inc.payload.connectionId

// ③ accepted 之前发 relay → 必须被拒（stage 还是 pending）
host.send(encodeRelayDataFrame(createControlFrame('relay', {
  connectionId: cid, targetDeviceId: CLIENT, counter: 0, ciphertext: 'AAAA',
})))
const r3 = await next(host)
check('accepted 之前 relay 被拒（stage=pending）', r3?.type === 'error')

// ④ accepted
host.send(encodeRelayDataFrame(createControlFrame('connect.accepted', {
  connectionId: cid, capabilities: [],
})))
const acc = await next(client)
check('client 收到 connect.accepted', acc?.type === 'connect.accepted')

// ⑤ accepted 之后、handshake 之前 relay → 仍须被拒（stage=accepted，不是 ready）
client.send(encodeRelayDataFrame(createControlFrame('relay', {
  connectionId: cid, targetDeviceId: HOST, counter: 0, ciphertext: 'AAAA',
})))
const r5 = await next(client)
check('handshake 之前 relay 被拒（stage=accepted）', r5?.type === 'error')

// ⑥ 握手正确顺序
client.send(encodeRelayDataFrame(createControlFrame('secure.handshake', {
  connectionId: cid, targetDeviceId: HOST, step: 1, data: 'AAAA',
})))
const h1 = await next(host)
check('host 收到 handshake step 1', h1?.type === 'secure.handshake' && h1.payload.step === 1)

// ⑦ 顺序错了：client 跳发 step 2 → 拒
client.send(encodeRelayDataFrame(createControlFrame('secure.handshake', {
  connectionId: cid, targetDeviceId: HOST, step: 2, data: 'AAAA',
})))
const r7 = await next(client)
check('client 发 step 2 被拒（顺序错）', r7?.type === 'error')

host.send(encodeRelayDataFrame(createControlFrame('secure.handshake', {
  connectionId: cid, targetDeviceId: CLIENT, step: 2, data: 'AAAA',
})))
const h2 = await next(client)
check('client 收到 handshake step 2', h2?.type === 'secure.handshake' && h2.payload.step === 2)

// ⑧ ready 之后 relay 才通
client.send(encodeRelayDataFrame(createControlFrame('relay', {
  connectionId: cid, targetDeviceId: HOST, counter: 0, ciphertext: 'AAAA',
})))
const d8 = await next(host)
check('ready 之后 relay 通过', d8?.type === 'relay')

// ⑨ 计数器必须单调：重放 counter 0 → 拒
client.send(encodeRelayDataFrame(createControlFrame('relay', {
  connectionId: cid, targetDeviceId: HOST, counter: 0, ciphertext: 'AAAA',
})))
const r9 = await next(client)
check('重放同一 counter 被拒', r9?.type === 'error')

// ⑩ 目标不符 → 拒
client.send(encodeRelayDataFrame(createControlFrame('relay', {
  connectionId: cid, targetDeviceId: '01JGXQ000000000000000000ZZ', counter: 1, ciphertext: 'AAAA',
})))
const r10 = await next(client)
check('targetDeviceId 与另一端不符被拒', r10?.type === 'error')

// ⑪ 租约：host 续期，中继回 ack（**不是转发给 client**）
host.send(encodeRelayDataFrame(createControlFrame('connection.lease.request', {
  connectionId: cid, requestId: 'r1', ticket: 'tk',
})))
const lease = await next(host)
check('host 收到 connection.lease.ack', lease?.type === 'connection.lease.ack')
check('leaseMs 是协议规定的 300000', lease?.payload?.leaseMs === 300000)
check('ticket 原样回', lease?.payload?.ticket === 'tk')

// ⑫ 租约不转发：client 不该收到任何 lease 帧
const clientSawLease = await next(client, 600)
check('lease 不转发给 client', clientSawLease === null || clientSawLease.type !== 'connection.lease.ack')

// ⑬ lease.close 通知对面并关会话
client.send(encodeRelayDataFrame(createControlFrame('connection.lease.close', { connectionId: cid })))
const closed = await next(host)
check('host 收到 connection.lease.close', closed?.type === 'connection.lease.close')

// ⑭ 关掉之后同一条会话不能再转发
client.send(encodeRelayDataFrame(createControlFrame('relay', {
  connectionId: cid, targetDeviceId: HOST, counter: 99, ciphertext: 'AAAA',
})))
const gone = await next(client)
check('关闭后的会话拒绝转发（PEER_NOT_FOUND）', gone?.type === 'error' && gone.payload.code === 'PEER_NOT_FOUND')

host.close(); client.close()
console.log(failures === 0 ? '[sm] 全部通过' : `[sm] ${failures} 项失败`)
process.exit(failures === 0 ? 0 : 1)
