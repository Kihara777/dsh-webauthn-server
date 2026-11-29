/**
 * 一次性隧道凭证。
 *
 * 它防的是「长期凭证泄漏 → 攻击者自己开一条隧道 → 把真 host 踢下线」。
 * 所以关键性质是 **用过即废**：泄漏的窗口只有「申请之后、拨号之前」那几秒。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { TunnelTokens } from '../../src/tunnel-tokens.js'

test('发出来的 token 是 43 字符 base64url —— 与上游 connectToken 同长度', () => {
  const tokens = new TunnelTokens()
  const token = tokens.issue({ hostId: 'h', userHandle: 'UH', tunnelId: 't1' })
  assert.equal(token.length, 43)
  assert.match(token, /^[A-Za-z0-9_-]{43}$/)
})

test('核销之后拿得到 hostId 与 userHandle', () => {
  const tokens = new TunnelTokens()
  const token = tokens.issue({ hostId: 'host-1', userHandle: 'UH1', tunnelId: 't1' })
  assert.deepEqual(tokens.consume(token), { hostId: 'host-1', userHandle: 'UH1', tunnelId: 't1' })
})

test('**用过即废** —— 同一个 token 第二次被拒', () => {
  const tokens = new TunnelTokens()
  const token = tokens.issue({ hostId: 'h', userHandle: 'UH', tunnelId: 't1' })
  assert.ok(tokens.consume(token) !== undefined)
  // 这一条是关键：泄漏的 token 只能被用一次。
  assert.equal(tokens.consume(token), undefined)
})

test('不认识的 token 返回 undefined，不抛', () => {
  const tokens = new TunnelTokens()
  assert.equal(tokens.consume('nope'), undefined)
  assert.equal(tokens.consume(''), undefined)
  assert.equal(tokens.consume(undefined), undefined)
})

test('过期的不能用，而且**过期之后也不留在表里**', () => {
  const tokens = new TunnelTokens({ ttlMs: 1 })
  const token = tokens.issue({ hostId: 'h', userHandle: 'UH', tunnelId: 't1' })
  // 等它过期
  const until = Date.now() + 5
  while (Date.now() < until) { /* 忙等，1 毫秒足够 */ }
  assert.equal(tokens.consume(token), undefined)
  // 过期的那一张已经被清掉，不该还挂着
  assert.equal(tokens.pending, 0)
})

test('每次发的都不一样', () => {
  const tokens = new TunnelTokens()
  const a = tokens.issue({ hostId: 'h', userHandle: 'UH', tunnelId: 't1' })
  const b = tokens.issue({ hostId: 'h', userHandle: 'UH', tunnelId: 't1' })
  assert.notEqual(a, b)
})

test('空 hostId / userHandle 直接抛 —— 那是调用方的 bug', () => {
  const tokens = new TunnelTokens()
  assert.throws(() => tokens.issue({ hostId: '', userHandle: 'UH', tunnelId: 't1' }), TypeError)
  assert.throws(() => tokens.issue({ hostId: 'h', userHandle: '', tunnelId: 't1' }), TypeError)
})

test('pending 数反映还没用掉的', () => {
  const tokens = new TunnelTokens()
  const a = tokens.issue({ hostId: 'h1', userHandle: 'U1', tunnelId: 't1' })
  tokens.issue({ hostId: 'h2', userHandle: 'U2', tunnelId: 't1' })
  assert.equal(tokens.pending, 2)
  tokens.consume(a)
  assert.equal(tokens.pending, 1)
})
