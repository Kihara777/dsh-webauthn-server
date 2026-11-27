import { createHarness } from '../support/harness.js'
import { join, next, send } from '../support/ws.js'
const h = await createHarness({ log: (m, d) => console.log("    [gw]", m, JSON.stringify(d ?? {})) })
// 打开网关日志，看它为什么没发 incoming
const H='01JGXQ000000000000000000W1', C='01JGXQ000000000000000000W2'
const c = await join(h, C, 'client')
const host = await join(h, H, 'host')
send(c, 'connect.request', { hostDeviceId: H, preferredTransports: ['p2p','relay'], capabilities: [] })
console.log('  host ①:', (await next(host))?.type)
console.log('  host ②:', (await next(host, 2000))?.type)
c.close(); host.close(); await h.close()
