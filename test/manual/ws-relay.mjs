/**
 * 验中继的核心职责：client 的 connect.request 能到 host，host 的 connect.accepted 能回 client。
 *
 * **这是「中继」两个字的全部内容。** 别的不通都能忍，这个不通就等于没有中继。
 */
import WebSocket from 'ws'
import { createControlFrame, encodeRelayDataFrame, decodeRelayDataFrame } from '@dsh-remote/protocol'

const BASE = 'http://127.0.0.1:8899'

async function join(deviceId, role) {
  const login = await (await fetch(`${BASE}/api/webauthn/login/session`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'probe@local.test', password: 'probe-only-local-2026' }),
  })).json()
  const reg = await (await fetch(`${BASE}/api/webauthn/devices`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${login.token}` },
    body: JSON.stringify({ v: 1, device: { deviceId, name: deviceId, role, platform: 'linux', identityKey: Buffer.alloc(32, 7).toString('base64url') } }),
  })).json()
  const ws = new WebSocket('ws://127.0.0.1:8899/')
  const acked = new Promise((res) => {
    ws.on('open', () => ws.send(encodeRelayDataFrame(createControlFrame('hello', {
      accessToken: reg.accessToken, deviceId, role, protocols: [1], capabilities: [],
    }))))
    ws.on('message', (d) => { if (decodeRelayDataFrame(d.toString()).type === 'hello.ack') res(true) })
  })
  const ok = await Promise.race([acked, new Promise((r) => setTimeout(() => r(false), 5000))])
  if (!ok) throw new Error(`${deviceId} 握手失败`)
  return ws
}

const HOST_ID = '01JGXQ000000000000000000H1'
const CLIENT_ID = '01JGXQ000000000000000000C1'
const host = await join(HOST_ID, 'host')
const client = await join(CLIENT_ID, 'client')
console.log('[relay] 两端都已加入')

// host 等 client 的请求
let incomingId
const hostGot = new Promise((res) => {
  host.on('message', (d) => {
    const f = decodeRelayDataFrame(d.toString())
    console.log('[host] ←', f.type); if (f.type === 'connect.request') res(f)
    if (f.type === 'connect.incoming') incomingId = f.payload.connectionId
  })
})
client.send(encodeRelayDataFrame(createControlFrame('connect.request', {
  hostDeviceId: HOST_ID, preferredTransports: ['relay'], capabilities: [],
})))
const req = await Promise.race([hostGot, new Promise((r) => setTimeout(() => r(null), 4000))])
console.log('[relay] host 收到 connect.request:', req ? '是' : '否（转发失败）')
// **等 connect.incoming 到**：中继是先转 request、再发 incoming，两条帧的到达
// 顺序不保证（同一个 socket 上是有序的，但 res() 在第一条就到了）。
// 测试里不等它，就等于在测一个还没建立好的会话。
await new Promise((r) => setTimeout(r, 300))

// host 回 accepted，client 应收到
const clientGot = new Promise((res) => {
  client.on('message', (d) => {
    const f = decodeRelayDataFrame(d.toString())
    if (f.type === 'connect.accepted') res(f)
  })
})
host.send(encodeRelayDataFrame(createControlFrame('connect.accepted', {
  connectionId: incomingId ?? 'MISSING', capabilities: [],
})))
const acc = await Promise.race([clientGot, new Promise((r) => setTimeout(() => r(null), 4000))])
console.log('[relay] client 收到 connect.accepted:', acc ? '是' : '否（反向转发失败）')

host.close(); client.close()
process.exit(req && acc ? 0 : 1)
