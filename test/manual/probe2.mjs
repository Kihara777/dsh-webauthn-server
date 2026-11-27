import { HostServerApi } from 'ds-harness-remote'
function memoryStore() { let v; return { async load(){return v}, async save(x){v=x}, async clear(){v=undefined} } }
const api = new HostServerApi('http://127.0.0.1:8899', memoryStore(), fetch, 'host', [])
const identity = { deviceId: '01JGXQ000000000000000000AA', name: 'probe', publicKey: 'pk', privateKey: 'sk' }
try {
  const c = await api.authenticate(identity)
  console.log('[probe2] authenticate OK:', Object.keys(c ?? {}))
} catch (e) {
  console.log('[probe2] authenticate FAIL:', e?.constructor?.name, e?.message, e?.code ?? '')
}
