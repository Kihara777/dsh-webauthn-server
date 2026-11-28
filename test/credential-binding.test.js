/**
 * 集成测试：**哪把钥匙连着**这条链，从 HTTP 一路到 WS。
 *
 * 单独测每一层是不够的 —— 这条链跨了四个模块：
 *
 *     PasskeyService.finishLogin → login() → AccountTokens
 *         → accessTokens（设备记录）→ Gateway → ActiveCredentials
 *
 * 任何一环丢字段，整条链就静默失效：界面上永远显示「没有设备在用」，
 * 而每一层的单元测试都是绿的。**这正是需要集成测试的那类缺陷。**
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHarness } from './support/harness.js'
import WebSocket from 'ws'
import { createControlFrame, encodeRelayDataFrame, decodeRelayDataFrame } from '@dsh-remote/protocol'
import { closeAll, IDENTITY_KEY } from './support/ws.js'

/** 登录 → 登记（带 credentialId）→ 连 WS，返回 socket 与用到的凭据。 */
async function connectWithCredential(harness, { deviceId, credentialId }) {
  const login = await (await fetch(`${harness.base}/api/v1/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'probe@local.test', password: 'probe-only-local-2026' }),
  })).json()

  const reg = await (await fetch(`${harness.base}/api/v1/devices/register`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${login.token}` },
    body: JSON.stringify({
      v: 1,
      device: { deviceId, name: deviceId, role: 'host', platform: 'linux', identityKey: IDENTITY_KEY },
      // **这一条就是那条缝**：登记时把来自 passkey 验证的 credentialId 一起报上来。
      credentialId,
    }),
  })).json()

  // **不能用 support 的 join**：它内部自己走一遍 login+register，不带 credentialId。
  // 这条测试要验的正是「登记时带上它」，所以这里手工建连接。
  const ws = new WebSocket(harness.ws)
  await new Promise((resolve, reject) => {
    ws.on('open', () => ws.send(encodeRelayDataFrame(createControlFrame('hello', {
      accessToken: reg.accessToken, deviceId, role: 'host', protocols: [1], capabilities: [],
    }))))
    ws.on('message', (d) => { if (decodeRelayDataFrame(d.toString()).type === 'hello.ack') resolve() })
    ws.on('error', reject)
    // **定时器要 unref**：不 unref 的话，即便测试已经结束，这个 5 秒定时器
    // 还会让进程继续等它 —— 在 `node --test` 的沙箱里表现为「测试超时」，
    // 而手工脚本最后 `process.exit(0)` 直接走掉，所以看不出来。
    setTimeout(() => reject(new Error('hello.ack 超时')), 5000).unref()
  })
  return { ws, accessToken: reg.accessToken }
}

test('登记时带上 credentialId，连接上线后那把钥匙被标为「在用」', async () => {
  const harness = await createHarness()
  try {
    await connectWithCredential(harness, { deviceId: '01JGXQ000000000000000000A1', credentialId: 'cred-1' })
    // 整条链的终点：管理界面要的就是这个
    assert.equal(harness.activeCredentials.isActive('cred-1'), true, '链条中间某一环丢了 credentialId')
  } finally {
    await harness.close()
  }
})

test('没带 credentialId 的连接不登记 —— 密码登录不该出现在「在用钥匙」里', async () => {
  const harness = await createHarness()
  try {
    await connectWithCredential(harness, { deviceId: '01JGXQ000000000000000000A2', credentialId: undefined })
    assert.deepEqual(harness.activeCredentials.activeIds, [])
  } finally {
    await harness.close()
  }
})

test('连接断开后那把钥匙不再标为「在用」', async () => {
  const harness = await createHarness()
  try {
    const { ws } = await connectWithCredential(harness, { deviceId: '01JGXQ000000000000000000A3', credentialId: 'cred-3' })
    assert.equal(harness.activeCredentials.isActive('cred-3'), true)
    ws.close()
    // 等服务端处理 close 事件
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(harness.activeCredentials.isActive('cred-3'), false)
  } finally {
    await harness.close()
  }
})

test('同一把钥匙重连：旧连接断开不会把新连接标记冲掉', async () => {
  const harness = await createHarness()
  try {
    const id = '01JGXQ000000000000000000A4'
    const first = await connectWithCredential(harness, { deviceId: id, credentialId: 'cred-4' })
    // 同设备再连一次 —— 服务端会替换旧连接并关掉它
    const second = await connectWithCredential(harness, { deviceId: id, credentialId: 'cred-4' })
    await new Promise((r) => setTimeout(r, 300))
    // **重连的瞬间两条共存**，旧的关闭不该让这把钥匙变成「没人用」。
    assert.equal(harness.activeCredentials.isActive('cred-4'), true, '重连把「在用」标记冲掉了')
    closeAll(second.ws)
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(harness.activeCredentials.isActive('cred-4'), false)
    void first
  } finally {
    await harness.close()
  }
})

test('断开一把在用的钥匙：连接真的被关掉', async () => {
  const harness = await createHarness()
  try {
    const { ws } = await connectWithCredential(harness, { deviceId: '01JGXQ000000000000000000A5', credentialId: 'cred-5' })
    const closed = new Promise((resolve) => ws.on('close', (code, reason) => resolve({ code, reason: String(reason) })))

    const count = harness.activeCredentials.disconnect('cred-5')
    assert.equal(count, 1)

    const result = await Promise.race([closed, new Promise((r) => setTimeout(() => r('timeout'), 2000))])
    // **必须真的断**：管理界面说「已断开」而连接还在，是最坏的那种说谎。
    assert.notEqual(result, 'timeout', '连接没有被关掉')
    assert.equal(result.code, 4004)
    assert.match(result.reason, /DISCONNECTED_BY_HOST/)
  } finally {
    await harness.close()
  }
})

test('断开之后那把钥匙不再标为「在用」', async () => {
  const harness = await createHarness()
  try {
    await connectWithCredential(harness, { deviceId: '01JGXQ000000000000000000A6', credentialId: 'cred-6' })
    harness.activeCredentials.disconnect('cred-6')
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(harness.activeCredentials.isActive('cred-6'), false)
  } finally {
    await harness.close()
  }
})
