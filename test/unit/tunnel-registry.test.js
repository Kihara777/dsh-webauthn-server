/**
 * 隧道登记表：**从 userHandle 直接找到隧道**。
 *
 * 它错了的后果是「请求打到错的机器上」或「打到一条已经死掉的连接上」——
 * 两者都无法被用户识别成「登记表坏了」。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { TunnelRegistry } from '../../src/tunnel-registry.js'

function fakeSocket(name) {
  return { name, closed: false, close(code, reason) { this.closed = true; this.code = code; this.reason = reason } }
}

test('登记之后 O(1) 查到', () => {
  const reg = new TunnelRegistry()
  const socket = fakeSocket('a')
  reg.attach('UH1', 'host-1', socket)
  assert.equal(reg.get('UH1').hostId, 'host-1')
  assert.equal(reg.get('UH1').socket, socket)
})

test('没登记过的 userHandle 返回 undefined，不抛', () => {
  const reg = new TunnelRegistry()
  assert.equal(reg.get('nope'), undefined)
})

test('同一个 userHandle 重连：旧连接被关掉，新的顶上来', () => {
  const reg = new TunnelRegistry()
  const oldSocket = fakeSocket('old')
  const newSocket = fakeSocket('new')
  reg.attach('UH1', 'host-1', oldSocket)
  reg.attach('UH1', 'host-1', newSocket)

  // **旧的要关掉** —— 两条隧道同时活着会让请求随机落到死的那条上。
  assert.equal(oldSocket.closed, true)
  assert.equal(oldSocket.code, 4009)
  assert.equal(reg.get('UH1').socket, newSocket)
  assert.equal(reg.size, 1)
})

test('**旧 socket 迟到的 detach 不能删掉新登记的**', () => {
  const reg = new TunnelRegistry()
  const oldSocket = fakeSocket('old')
  const newSocket = fakeSocket('new')
  reg.attach('UH1', 'host-1', oldSocket)
  reg.attach('UH1', 'host-1', newSocket)

  // 旧连接被关掉时，它的 close 事件可能在新登记**之后**才到。
  assert.equal(reg.detach(oldSocket), true)
  // 但新的那条必须还在。
  assert.equal(reg.get('UH1')?.socket, newSocket, '旧 socket 的 detach 把新条目删了')
})

test('detach 按 socket 反查，不用再传 userHandle', () => {
  const reg = new TunnelRegistry()
  const socket = fakeSocket('a')
  reg.attach('UH1', 'host-1', socket)
  assert.equal(reg.detach(socket), true)
  assert.equal(reg.get('UH1'), undefined)
  assert.equal(reg.size, 0)
})

test('detach 一条没登过的 socket 返回 false，不抛', () => {
  const reg = new TunnelRegistry()
  assert.equal(reg.detach(fakeSocket('ghost')), false)
})

test('hostIds 列出当前在线的', () => {
  const reg = new TunnelRegistry()
  reg.attach('UH1', 'host-1', fakeSocket('a'))
  reg.attach('UH2', 'host-2', fakeSocket('b'))
  assert.deepEqual(reg.hostIds().sort(), ['host-1', 'host-2'])
})

test('空 userHandle 直接抛 —— 那是调用方的 bug，不该静默', () => {
  const reg = new TunnelRegistry()
  assert.throws(() => reg.attach('', 'host-1', fakeSocket('a')), TypeError)
  assert.throws(() => reg.attach(undefined, 'host-1', fakeSocket('a')), TypeError)
})

test('旧 socket.close 抛错不影响登记', () => {
  const reg = new TunnelRegistry()
  const bad = { close() { throw new Error('already gone') } }
  reg.attach('UH1', 'host-1', bad)
  assert.doesNotThrow(() => reg.attach('UH1', 'host-1', fakeSocket('new')))
  assert.equal(reg.get('UH1').socket.name, 'new')
})
