import { createHarness } from '../support/harness.js'
import WebSocket from 'ws'
import { createControlFrame, encodeRelayDataFrame, decodeRelayDataFrame } from '@dsh-remote/protocol'
const IDENTITY_KEY = Buffer.alloc(32, 7).toString('base64url')
const h = await createHarness()
const deviceId = '01JGXQ000000000000000000A1'
const login = await (await fetch(`${h.base}/api/webauthn/login/session`, {
  method:'POST', headers:{'content-type':'application/json'},
  body: JSON.stringify({email:'probe@local.test',password:'probe-only-local-2026'})})).json()
console.log('  login ok:', !!login.token)
const reg = await (await fetch(`${h.base}/api/webauthn/devices`, {
  method:'POST', headers:{'content-type':'application/json',authorization:`Bearer ${login.token}`},
  body: JSON.stringify({ v:1, device:{deviceId,name:'a',role:'host',platform:'linux',identityKey:IDENTITY_KEY}, credentialId:'cred-1' })})).json()
console.log('  reg ok:', !!reg.accessToken)
const ws = new WebSocket(h.ws)
await new Promise((res, rej) => {
  ws.on('open', () => ws.send(encodeRelayDataFrame(createControlFrame('hello', { accessToken: reg.accessToken, deviceId, role:'host', protocols:[1], capabilities:[] }))))
  ws.on('message', (d) => { if (decodeRelayDataFrame(d.toString()).type==='hello.ack') res() })
  ws.on('error', rej)
  setTimeout(()=>rej(new Error('timeout')), 5000)
})
console.log('  在用:', h.activeCredentials.activeIds)
ws.close()
await h.close()
console.log('  完成')
