import { HostServerApi, ServerCredentialStore } from 'ds-harness-remote'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const store = new ServerCredentialStore(mkdtempSync(join(tmpdir(), 'p4-')))
const api = new HostServerApi('http://127.0.0.1:8899', store, fetch, 'host', [])
console.log('[probe4] baseUrl =', api.baseUrl)
// 客户端连接时用的 WS URL（websocketUrl2 的镜像）
const u = new URL(api.baseUrl)
u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:'
console.log('[probe4] 会尝试的 WS URL =', u.href)
