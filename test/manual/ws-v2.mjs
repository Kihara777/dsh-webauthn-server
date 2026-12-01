/**
 * 按 0.5.21 协议验网关：登录 → 登记 → hello → hello.ack。
 * 全程用协议包自己的编解码器，不手写 JSON。
 */
import WebSocket from 'ws'
import { createControlFrame, encodeRelayDataFrame, decodeRelayDataFrame } from '@dsh-remote/protocol'

const BASE = 'http://127.0.0.1:8899'
const login = await (await fetch(`${BASE}/api/webauthn/login/session`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email: 'probe@local.test', password: 'probe-only-local-2026' }),
})).json()
const accountToken = login.token
const deviceId = '01JGXQ000000000000000000AA'
const reg = await (await fetch(`${BASE}/api/webauthn/devices`, {
  method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${accountToken}` },
  body: JSON.stringify({ v: 1, device: { deviceId, name: 'probe', role: 'host', platform: 'linux', identityKey: 'pk' } }),
})).json()
console.log('[v2] 登记 OK，accessToken 前缀:', String(reg.accessToken).slice(0, 8))

const ws = new WebSocket('ws://127.0.0.1:8899/')
const done = new Promise((res) => {
  ws.on('open', () => {
    ws.send(encodeRelayDataFrame(createControlFrame('hello', {
      accessToken: reg.accessToken, deviceId, role: 'host', protocols: [1], capabilities: [],
    })))
  })
  ws.on('message', (d) => {
    const f = decodeRelayDataFrame(d.toString())
    console.log('[v2] ←', f.type, JSON.stringify(f.payload ?? {}).slice(0, 80))
    if (f.type === 'hello.ack') res(true)
    if (f.type === 'error') res(false)
  })
  ws.on('error', (e) => { console.log('[v2] ws error:', e.message); res(false) })
})
const ok = await Promise.race([done, new Promise((r) => setTimeout(() => r(false), 6000))])
console.log(ok ? '[v2] 握手成功' : '[v2] 握手失败')
ws.close()
process.exit(ok ? 0 : 1)
