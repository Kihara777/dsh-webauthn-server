/** 验中继的核心职责：一端的 enc 帧能原样到另一端。 */
import WebSocket from 'ws'
const URL = 'ws://127.0.0.1:8899/'
const open = (hello) => new Promise((res) => {
  const ws = new WebSocket(URL)
  ws.on('open', () => ws.send(JSON.stringify(hello)))
  ws.on('message', (d) => {
    const f = JSON.parse(d.toString())
    if (f.t === 'hello-ok') res(ws)
  })
})
const host = await open({ t: 'hello', role: 'host', protocol: 1, hostId: 'H1' })
const client = await open({ t: 'hello', role: 'client', protocol: 1, clientId: 'C1' })
// 两端还没配对，先看中继会不会拒绝转给不存在的对端
const got = new Promise((res) => host.on('message', (d) => res(JSON.parse(d.toString()))))
client.send(JSON.stringify({ t: 'enc', ciphertext: 'AAAA', seq: 1 }))
const reply = await Promise.race([got, new Promise((r) => setTimeout(() => r({ t: 'timeout' }), 2000))])
console.log('[two] 未配对时 client 发 enc，host 收到:', JSON.stringify(reply).slice(0, 120))
host.close(); client.close()
