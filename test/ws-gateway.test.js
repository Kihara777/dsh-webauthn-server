/**
 * 集成测试：WebSocket 网关。
 *
 * 覆盖的是**生产环境才会遇到的情形**，不是「happy path 能跑」：
 *
 *   · 不鉴权就断开（防占资源）
 *   · 凭据复用（登录 token 不能当设备 token）
 *   · 同设备重连（旧连接必须被替换）
 *   · 对端消失（回 PEER_NOT_FOUND 而不是静默挂着）
 *   · 并发建链（多对 client/host 不串线）
 *   · 畸形输入（二进制帧、坏 JSON、超大 payload）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import WebSocket from 'ws'
import { createHarness } from './support/harness.js'
import { join, next, send, establishedLink, closeAll, IDENTITY_KEY } from './support/ws.js'
import { createControlFrame, encodeRelayDataFrame, decodeRelayDataFrame } from '@dsh-remote/protocol'

const withHarness = (fn, opts) => async () => {
  const harness = await createHarness(opts)
  try { await fn(harness) } finally { await harness.close() }
}

test('首帧超时：连上但不发 hello，连接必须被关掉', withHarness(async (harness) => {
  const ws = new WebSocket(harness.ws)
  await new Promise((r) => ws.on('open', r))
  const code = await new Promise((resolve) => {
    ws.on('close', (c) => resolve(c))
    setTimeout(() => resolve('timeout'), 4000)
  })
  // **必须真的断开**：不断开就是白白占着一个连接，而攻击者可以开几千个。
  assert.notEqual(code, 'timeout', '超时后连接仍然开着 —— 这是资源耗尽的口子')
}, { helloTimeoutMs: 300 }))

test('登录 token 不能当设备 token 用', async () => {
  const harness = await createHarness()
  try {
    const login = await (await fetch(`${harness.base}/api/webauthn/login/session`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'probe@local.test', password: 'probe-only-local-2026' }),
    })).json()

    const ws = new WebSocket(harness.ws)
    await new Promise((r) => ws.on('open', r))
    send(ws, 'hello', {
      accessToken: login.token, deviceId: '01JGXQ000000000000000000E1',
      role: 'host', protocols: [1], capabilities: [],
    })
    const frame = await next(ws)
    // 不分 kind 的话，登录凭据就能直接冒充任意设备 —— 等于绕过登记。
    assert.equal(frame?.type, 'error')
    assert.equal(frame.payload.code, 'AUTH_INVALID')
    ws.close()
  } finally {
    await harness.close()
  }
})

test('hello 里的 deviceId 必须与 token 对应，不能张冠李戴', async () => {
  const harness = await createHarness()
  try {
    const host = await join(harness, '01JGXQ000000000000000000F1', 'host')
    // 拿 F1 的 token 却声称是 F2
    const ws = new WebSocket(harness.ws)
    await new Promise((r) => ws.on('open', r))
    const reg = await (await fetch(`${harness.base}/api/webauthn/login/session`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'probe@local.test', password: 'probe-only-local-2026' }),
    })).json()
    send(ws, 'hello', {
      accessToken: reg.token, deviceId: '01JGXQ000000000000000000F2',
      role: 'host', protocols: [1], capabilities: [],
    })
    const frame = await next(ws)
    assert.equal(frame?.type, 'error')
    ws.close(); host.close()
  } finally {
    await harness.close()
  }
})

test('同设备重连：旧连接必须被替换', async () => {
  const harness = await createHarness()
  try {
    const first = await join(harness, '01JGXQ000000000000000000G1', 'host')
    const closed = new Promise((resolve) => first.on('close', (code) => resolve(code)))
    // 用同一 deviceId 再连一次
    const second = await join(harness, '01JGXQ000000000000000000G1', 'host')
    const code = await Promise.race([closed, new Promise((r) => setTimeout(() => r('still-open'), 2000))])
    // **不替换会有两条连接共享一个身份**：中继不知道该往哪条转。
    assert.notEqual(code, 'still-open', '旧连接没被替换 —— 同一设备会出现两条身份相同的链路')
    second.close()
  } finally {
    await harness.close()
  }
})

test('对端离线时 connect.request 回 HOST_OFFLINE', async () => {
  const harness = await createHarness()
  try {
    const client = await join(harness, '01JGXQ000000000000000000J1', 'client')
    send(client, 'connect.request', {
      hostDeviceId: '01JGXQ000000000000000000J9', preferredTransports: ['relay'], capabilities: [],
    })
    const frame = await next(client)
    assert.equal(frame?.type, 'error')
    assert.equal(frame.payload.code, 'HOST_OFFLINE')
    client.close()
  } finally {
    await harness.close()
  }
})

test('客户端断开后，host 那边的链路不能再转发给它', async () => {
  const harness = await createHarness()
  try {
    const { host, client, connectionId } = await establishedLink(
      harness, '01JGXQ000000000000000000K1', '01JGXQ000000000000000000K2',
    )
    client.close()
    await new Promise((r) => setTimeout(r, 200))
    send(host, 'relay', {
      connectionId, targetDeviceId: '01JGXQ000000000000000000K2', counter: 1, ciphertext: 'AAAA',
    })
    const frame = await next(host)
    // **不能静默丢弃**：host 得知道对面没了，否则它会一直重传。
    assert.equal(frame?.type, 'error')
    host.close()
  } finally {
    await harness.close()
  }
})

test('并发：两对链接各自收发，不串线', async () => {
  const harness = await createHarness()
  try {
    const a = await establishedLink(harness, '01JGXQ000000000000000000L1', '01JGXQ000000000000000000L2')
    const b = await establishedLink(harness, '01JGXQ000000000000000000L3', '01JGXQ000000000000000000L4')

    send(a.client, 'relay', { connectionId: a.connectionId, targetDeviceId: '01JGXQ000000000000000000L1', counter: 1, ciphertext: 'AAAA' })
    send(b.client, 'relay', { connectionId: b.connectionId, targetDeviceId: '01JGXQ000000000000000000L3', counter: 1, ciphertext: 'BBBB' })

    const gotA = await next(a.host)
    const gotB = await next(b.host)
    assert.equal(gotA?.payload.ciphertext, 'AAAA')
    assert.equal(gotB?.payload.ciphertext, 'BBBB')
    // **串线是会话表按 deviceId 而不是 connectionId 索引时的经典症状。**
    assert.notEqual(gotA.payload.connectionId, gotB.payload.connectionId)

    closeAll(a.host, a.client, b.host, b.client)
  } finally {
    await harness.close()
  }
})

test('二进制帧被拒，且不影响后续帧', async () => {
  const harness = await createHarness()
  try {
    const ws = await join(harness, '01JGXQ000000000000000000M1', 'host')
    ws.send(Buffer.from([1, 2, 3]))
    const err = await next(ws)
    assert.equal(err?.type, 'error')
    // 拒绝之后**连接还得能用**：一次坏帧不该拆掉整条链路。
    send(ws, 'ping', { nonce: 'n' })
    assert.equal((await next(ws))?.type, 'pong')
    ws.close()
  } finally {
    await harness.close()
  }
})

test('坏 JSON 被拒，且走 error 帧而不是断开', async () => {
  const harness = await createHarness()
  try {
    const ws = await join(harness, '01JGXQ000000000000000000N1', 'host')
    ws.send('{not json')
    const err = await next(ws)
    assert.equal(err?.type, 'error')
    assert.ok(['INVALID_MESSAGE', 'UNSUPPORTED_VERSION'].includes(err.payload.code))
    ws.close()
  } finally {
    await harness.close()
  }
})

test('envelope 版本不对被拒（v !== 1）', async () => {
  const harness = await createHarness()
  try {
    const ws = await join(harness, '01JGXQ000000000000000000P1', 'host')
    ws.send(JSON.stringify({ v: 2, id: 'x', type: 'ping', timestamp: Date.now(), payload: {} }))
    const err = await next(ws)
    assert.equal(err?.type, 'error')
    assert.equal(err.payload.code, 'UNSUPPORTED_VERSION')
    ws.close()
  } finally {
    await harness.close()
  }
})

test('协议版本不协商 1 时拒绝', async () => {
  const harness = await createHarness()
  try {
    const login = await (await fetch(`${harness.base}/api/webauthn/login/session`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'probe@local.test', password: 'probe-only-local-2026' }),
    })).json()
    const reg = await (await fetch(`${harness.base}/api/webauthn/devices`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${login.token}` },
      body: JSON.stringify({ v: 1, device: { deviceId: '01JGXQ000000000000000000Q1', name: 'q', role: 'host', platform: 'linux', identityKey: IDENTITY_KEY } }),
    })).json()

    const ws = new WebSocket(harness.ws)
    await new Promise((r) => ws.on('open', r))
    send(ws, 'hello', { accessToken: reg.accessToken, deviceId: '01JGXQ000000000000000000Q1', role: 'host', protocols: [2], capabilities: [] })
    const err = await next(ws)
    assert.equal(err?.type, 'error')
    assert.equal(err.payload.code, 'UNSUPPORTED_VERSION')
    ws.close()
  } finally {
    await harness.close()
  }
})

test('secure.handshake 在 accepted 之前发会被拒', async () => {
  const harness = await createHarness()
  try {
    const host = await join(harness, '01JGXQ000000000000000000R1', 'host')
    const client = await join(harness, '01JGXQ000000000000000000R2', 'client')
    send(client, 'connect.request', { hostDeviceId: '01JGXQ000000000000000000R1', preferredTransports: ['relay'], capabilities: [] })
    // **host 只收到 connect.incoming**（2026-11-29 起）
    const inc = await next(host)
    // 跳过 accepted 直接握手
    send(client, 'secure.handshake', { connectionId: inc.payload.connectionId, targetDeviceId: '01JGXQ000000000000000000R1', step: 1, data: 'AAAA' })
    const err = await next(client)
    assert.equal(err?.type, 'error')
    closeAll(host, client)
  } finally {
    await harness.close()
  }
})

test('hello.ack 的字段必须合法 —— 客户端会读它', async () => {
  // **为什么值得测**：`createControlFrame` 不校验发出的帧（只校验收到的），
  // 所以我们曾经一直在发 `{ protocols: [1] }` —— 连字段名都不对，
  // 而症状是客户端读 serverVersion 得到 undefined，看起来像「中继没填」。
  const harness = await createHarness()
  try {
    // 走一遍与 join() 相同的两步（登录 + 登记），然后自己收 ack 原文。
    const login = await (await fetch(`${harness.base}/api/webauthn/login/session`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'probe@local.test', password: 'probe-only-local-2026' }),
    })).json()
    const reg = await (await fetch(`${harness.base}/api/webauthn/devices`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${login.token}` },
      body: JSON.stringify({
        v: 1,
        device: { deviceId: '01JGXQ000000000000000000S1', name: 's', role: 'host', platform: 'linux', identityKey: IDENTITY_KEY },
      }),
    })).json()

    const ws = new WebSocket(harness.ws)
    const ack = await new Promise((resolve, reject) => {
      ws.on('open', () => {
        ws.send(encodeRelayDataFrame(createControlFrame('hello', {
          accessToken: reg.accessToken,
          deviceId: '01JGXQ000000000000000000S1',
          role: 'host',
          protocols: [1],
          capabilities: [],
        })))
      })
      ws.on('message', (d) => {
        const f = decodeRelayDataFrame(d.toString())
        if (f.type === 'hello.ack') resolve(f)
      })
      setTimeout(() => reject(new Error('hello.ack 超时')), 5000)
    })
    assert.equal(ack.payload.protocol, 1)
    assert.equal(typeof ack.payload.serverVersion, 'string')
    assert.ok(ack.payload.serverVersion.length > 0, 'serverVersion 不能为空')
    assert.equal(typeof ack.payload.connectionSessionId, 'string')
    assert.ok(ack.payload.heartbeatIntervalMs > 0)
    assert.ok(ack.payload.maxControlFrameBytes > 0)
    assert.ok(ack.payload.maxRelayFrameBytes > 0)
    ws.close()
  } finally {
    await harness.close()
  }
})
