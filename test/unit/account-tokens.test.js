/**
 * 单元测试：token ↔ 凭据的关联，与「哪条连接在用哪把钥匙」。
 *
 * 这两层决定管理界面能不能说真话：
 *   · 关联错了 → 界面上标错「正在使用」，用户断错设备
 *   · 生命周期错了 → 刚断开就显示没人用，或者断了还在
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AccountTokens, ActiveCredentials } from '../../src/account-tokens.js'

const makeClock = (start = 1_000_000) => {
  let t = start
  return { now: () => t, advance: (ms) => { t += ms } }
}

// ── AccountTokens ──────────────────────────────────────────────

test('passkey 登录的 token 带上 credentialId', () => {
  const tokens = new AccountTokens()
  const token = tokens.issue({ account: 'passkey:u1', expiresAt: Date.now() + 1e6, credentialId: 'cred-1' })
  assert.equal(tokens.get(token).credentialId, 'cred-1')
})

test('密码登录的 token 没有 credentialId —— 那不是它的语义', () => {
  const tokens = new AccountTokens()
  const token = tokens.issue({ account: 'probe@local.test', expiresAt: Date.now() + 1e6 })
  // 密码登录没经过任何钥匙，硬塞一个会让「哪把钥匙在看」变成谎话。
  assert.equal(tokens.get(token).credentialId, undefined)
  assert.equal('credentialId' in tokens.get(token), false)
})

test('token 不可预测', () => {
  const tokens = new AccountTokens()
  const seen = new Set()
  for (let i = 0; i < 20; i++) seen.add(tokens.issue({ account: 'a', expiresAt: Date.now() + 1e6 }))
  assert.equal(seen.size, 20)
})

test('过期 token 查不到，且不再占内存', () => {
  const clock = makeClock()
  const tokens = new AccountTokens({ now: clock.now })
  const token = tokens.issue({ account: 'a', expiresAt: clock.now() + 1000, credentialId: 'c' })
  clock.advance(1001)
  assert.equal(tokens.get(token), undefined)
  assert.equal(tokens.size, 0)
})

// ── ActiveCredentials ─────────────────────────────────────────

/** 最小 socket 替身。 */
function fakeSocket(name) {
  return { name, closed: false, close(code, reason) { this.closed = true; this.code = code; this.reason = reason } }
}

test('连接上线后，那把钥匙被标为「正在使用」', () => {
  const active = new ActiveCredentials()
  const s = fakeSocket('a')
  active.attach('cred-1', 'device-1', s)
  assert.equal(active.isActive('cred-1'), true)
  assert.deepEqual(active.activeIds, ['cred-1'])
})

test('没有 credentialId 的连接不登记 —— 密码登录的连接不该出现在「在用钥匙」里', () => {
  const active = new ActiveCredentials()
  active.attach(undefined, 'device-1', fakeSocket('a'))
  assert.equal(active.activeIds.length, 0)
})

test('同一把钥匙的多条连接：全部断开后才算「没人用」', () => {
  const active = new ActiveCredentials()
  const a = fakeSocket('a')
  const b = fakeSocket('b')
  active.attach('cred-1', 'device-1', a)
  active.attach('cred-1', 'device-1', b)

  active.detach('cred-1', a)
  // **重连的瞬间会短暂两条共存** —— 只删一条就判「没人用」是错的。
  assert.equal(active.isActive('cred-1'), true)

  active.detach('cred-1', b)
  assert.equal(active.isActive('cred-1'), false)
})

test('detach 一条没登记过的连接不抛错', () => {
  const active = new ActiveCredentials()
  assert.doesNotThrow(() => active.detach('nope', fakeSocket('x')))
  assert.doesNotThrow(() => active.detach(undefined, fakeSocket('x')))
})

test('排序：正在用的排最前', () => {
  const active = new ActiveCredentials()
  active.attach('cred-b', 'd', fakeSocket('a'))
  const ordered = active.order(['cred-a', 'cred-b', 'cred-c'])
  assert.equal(ordered[0], 'cred-b')
  // 其余保持相对顺序
  assert.deepEqual(ordered.slice(1), ['cred-a', 'cred-c'])
})

test('断开：踢掉这个凭据的所有连接，返回条数', () => {
  const active = new ActiveCredentials()
  const a = fakeSocket('a')
  const b = fakeSocket('b')
  active.attach('cred-1', 'device-1', a)
  active.attach('cred-1', 'device-1', b)

  const closed = active.disconnect('cred-1')
  assert.equal(closed, 2)
  assert.equal(a.closed, true)
  assert.equal(b.closed, true)
  // **用我们自己的码**：客户端能据此区分「被管理端断开」与「网络问题」。
  assert.equal(a.code, 4004)
  assert.equal(a.reason, 'DISCONNECTED_BY_HOST')
  assert.equal(active.isActive('cred-1'), false)
})

test('断开一把没在用的钥匙返回 0，不抛', () => {
  const active = new ActiveCredentials()
  assert.equal(active.disconnect('never'), 0)
})

test('某条 socket 关失败不影响其他条', () => {
  const active = new ActiveCredentials()
  const bad = { close() { throw new Error('already gone') } }
  const good = fakeSocket('good')
  active.attach('cred-1', 'd', bad)
  active.attach('cred-1', 'd', good)
  // 已经关掉的连接不该让整个断开操作失败 —— 那会让界面上「断开」点了没反应。
  assert.doesNotThrow(() => active.disconnect('cred-1'))
  assert.equal(good.closed, true)
})
