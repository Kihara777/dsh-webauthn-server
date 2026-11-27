/**
 * 验「Host 能不能连上并保持连接」——第 1 步缺的就是这一层。
 *
 * 用原版 HostServerApi 验过的路径不变，但现在起点之后要能开 WS。
 */
import WebSocket from 'ws'

const URL = process.env.PROBE_WS ?? 'ws://127.0.0.1:8899/'
const ws = new WebSocket(URL)
const timer = setTimeout(() => { console.log('[ws] 超时'); process.exit(1) }, 8000)

ws.on('open', () => {
  ws.send(JSON.stringify({ t: 'hello', role: 'host', protocol: 1, hostId: 'probe-host', label: 'probe' }))
})
ws.on('message', (data) => {
  const frame = JSON.parse(data.toString())
  console.log('[ws] ←', JSON.stringify(frame).slice(0, 200))
  if (frame.t === 'hello-ok') {
    ws.send(JSON.stringify({ t: 'ping' }))
  } else if (frame.t === 'pong') {
    console.log('[ws] 握手 + 心跳都通，连接保持')
    clearTimeout(timer)
    ws.close()
    process.exit(0)
  }
})
ws.on('error', (e) => { console.log('[ws] error:', e.message); clearTimeout(timer); process.exit(1) })
