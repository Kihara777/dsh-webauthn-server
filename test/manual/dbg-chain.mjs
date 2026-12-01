import { createHarness } from '../support/harness.js'
import WebSocket from 'ws'
import { createControlFrame, encodeRelayDataFrame, decodeRelayDataFrame } from '@dsh-remote/protocol'
const h = await createHarness()
const login = await (await fetch(`${h.base}/api/webauthn/login/session`, {
  method:'POST', headers:{'content-type':'application/json'},
  body: JSON.stringify({email:'probe@local.test',password:'probe-only-local-2026'})})).json()
const reg = await (await fetch(`${h.base}/api/webauthn/devices`, {
  method:'POST', headers:{'content-type':'application/json',authorization:`Bearer ${login.token}`},
  body: JSON.stringify({ v:1, device:{deviceId:'01JGXQ000000000000000000A1',name:'a',role:'host',platform:'linux',identityKey:'B'.repeat(43)}, credentialId:'cred-1' })})).json()
console.log('  accessToken:', String(reg.accessToken).slice(0,8))
const ws = new WebSocket(h.ws)
ws.on('open', () => {
  console.log('  已连上，发 hello')
  ws.send(encodeRelayDataFrame(createControlFrame('hello', { accessToken: reg.accessToken, deviceId:'01JGXQ000000000000000000A1', role:'host', protocols:[1], capabilities:[] })))
})
ws.on('message', (d) => {
  const f = decodeRelayDataFrame(d.toString())
  console.log('  ←', f.type, JSON.stringify(f.payload ?? {}).slice(0,80))
  if (f.type === 'hello.ack') { console.log('  在用:', h.activeCredentials.activeIds); ws.close(); h.close().then(()=>process.exit(0)) }
})
ws.on('error', (e) => { console.log('  ws error:', e.message); process.exit(1) })
setTimeout(() => { console.log('  超时'); process.exit(1) }, 6000)
