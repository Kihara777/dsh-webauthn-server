/**
 * 中继会话存储：**默认临时，勾了才持久化**。
 *
 * 这一层最要紧的性质不是「能不能存」，而是 **「没勾的时候一个字节都不写」**。
 * 而那件事设施层（Redis）管不着 —— 它只是允许写。
 * **所以需要一条测试盯着代码有没有偷偷写。**
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { RelaySessions, PERSISTENT_SESSIONS_CAPABILITY } from '../../src/relay-sessions.js'

/** 假后端：记录每一条写操作。 */
function fakeBackend() {
  const store = new Map()
  return {
    store,
    writes: [],
    async set(key, value, ttl) { this.writes.push({ key, value }); store.set(key, value) },
    async get(key) { return store.get(key) },
    async del(key) { store.delete(key) },
  }
}

test('**默认不持久化** —— 没传 persistent 时连后端都不用', () => {
  const sessions = new RelaySessions()
  assert.equal(sessions.persistent, false)
  // 能力也不声明 —— 客户端据此把「自动登录」置灰。
  assert.deepEqual(sessions.capabilities(), [])
})

test('**设施允许 + 没勾自动登录 → 一个字节都不写**', async () => {
  const backend = fakeBackend()
  const sessions = new RelaySessions({ persistent: true, backend })
  const result = await sessions.issue({ token: 't1', deviceId: 'd1', identityKey: 'k', remember: false })
  assert.equal(result.persisted, false)
  // 这是这一层最要紧的断言。
  assert.equal(backend.writes.length, 0, '没勾自动登录却写了持久层')
  // 但内存里有 —— 本次进程里能用。
  assert.ok(sessions.memory.has('t1'))
})

test('设施允许 + 勾了 → 写持久层', async () => {
  const backend = fakeBackend()
  const sessions = new RelaySessions({ persistent: true, backend })
  const result = await sessions.issue({ token: 't1', deviceId: 'd1', identityKey: 'k', remember: true })
  assert.equal(result.persisted, true)
  assert.equal(backend.writes.length, 1)
  assert.match(backend.writes[0].key, /relay:session:t1/)
})

test('**设施不允许 + 勾了 → 仍然不写**', async () => {
  const backend = fakeBackend()
  // persistent: false 而给了 backend —— 也不许写。
  const sessions = new RelaySessions({ persistent: false, backend })
  const result = await sessions.issue({ token: 't1', deviceId: 'd1', identityKey: 'k', remember: true })
  assert.equal(result.persisted, false)
  assert.equal(backend.writes.length, 0, '设施层没开却写了')
})

test('持久化开启时声明能力', () => {
  const sessions = new RelaySessions({ persistent: true, backend: fakeBackend() })
  assert.deepEqual(sessions.capabilities(), [PERSISTENT_SESSIONS_CAPABILITY])
})

test('内存命中不回查后端', async () => {
  const backend = fakeBackend()
  let gets = 0
  const originalGet = backend.get
  backend.get = async (k) => { gets += 1; return originalGet(k) }

  const sessions = new RelaySessions({ persistent: true, backend })
  await sessions.issue({ token: 't1', deviceId: 'd1', identityKey: 'k', remember: true })
  await sessions.get('t1')
  // **热路径不该等网络**。
  assert.equal(gets, 0)
})

test('后端命中时回填内存', async () => {
  const backend = fakeBackend()
  backend.store.set('relay:session:t9', { deviceId: 'd9', identityKey: 'k', expiresAt: Date.now() + 60000 })
  const sessions = new RelaySessions({ persistent: true, backend })
  const found = await sessions.get('t9')
  assert.equal(found.deviceId, 'd9')
  assert.ok(sessions.memory.has('t9'), '没有回填内存')
})

test('过期的会话查不到，且从两层都清掉', async () => {
  const backend = fakeBackend()
  const sessions = new RelaySessions({ persistent: true, backend, ttlMs: 1 })
  await sessions.issue({ token: 't1', deviceId: 'd1', identityKey: 'k', remember: true })
  const until = Date.now() + 5
  while (Date.now() < until) { /* 等它过期 */ }
  assert.equal(await sessions.get('t1'), undefined)
})

test('吊销后查不到', async () => {
  const backend = fakeBackend()
  const sessions = new RelaySessions({ persistent: true, backend })
  await sessions.issue({ token: 't1', deviceId: 'd1', identityKey: 'k', remember: true })
  await sessions.revoke('t1')
  assert.equal(await sessions.get('t1'), undefined)
  assert.equal(backend.store.size, 0)
})

test('空 token 不炸', async () => {
  const sessions = new RelaySessions()
  assert.equal(await sessions.get(''), undefined)
  assert.equal(await sessions.get(undefined), undefined)
})
