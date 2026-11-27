import { HostServerApi, ServerCredentialStore } from 'ds-harness-remote'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'probe-'))
// 真 store：和 dsh 里用的是同一个类
const store = new ServerCredentialStore(dir)
const api = new HostServerApi('http://127.0.0.1:8899', store, fetch, 'host', [])
// deviceId 必须过 deviceIdSchema：ULID(26) 或 UUID
const identity = { deviceId: '01JGXQ000000000000000000AA', name: 'probe', publicKey: 'pk', privateKey: 'sk' }
try {
  const c = await api.authenticate(identity)
  console.log('[probe3] authenticate OK:', Object.keys(c ?? {}))
} catch (e) {
  console.log('[probe3] FAIL:', e?.constructor?.name, '|', e?.message, '| code=', e?.code ?? '', '| status=', e?.status ?? '')
}
