/**
 * 单元测试：帧队列本身。
 *
 * 这是**测试工具**的测试 —— 有必要，因为它坏过一次，
 * 而那次的表现是「服务器没发帧」，害我查了一个小时的地方。
 *
 * **一个坏的观测工具比没有观测更糟：它会让你修错地方。**
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createControlFrame, encodeRelayDataFrame } from '@dsh-remote/protocol'
import { next, attach } from '../support/ws.js'

/** 最小的 ws 替身：只有 on/off/emit 与 `send` 的同形。 */
function fakeSocket() {
  const emitter = new EventEmitter()
  return {
    on: (event, handler) => emitter.on(event, handler),
    off: (event, handler) => emitter.off(event, handler),
    emit: (event, ...args) => emitter.emit(event, ...args),
    /** 模拟服务器推一帧。 */
    push(type, payload = {}) {
      this.emit('message', encodeRelayDataFrame(createControlFrame(type, payload)))
    },
  }
}

test('按到达顺序取帧', async () => {
  const ws = attach(fakeSocket())
  ws.push('ping', { nonce: 'a' })
  ws.push('ping', { nonce: 'b' })
  assert.equal((await next(ws)).payload.nonce, 'a')
  assert.equal((await next(ws)).payload.nonce, 'b')
})

test('两帧在同一个 tick 到达也不丢 —— 这正是第一版丢帧的地方', async () => {
  const ws = attach(fakeSocket())
  // **第一版 next() 是「现挂监听器 + 收一帧就摘」**，
  // 两帧同时到会丢第二帧。这条测试就是钉住那个 bug。
  ws.push('connect.request', { hostDeviceId: 'h' })
  ws.push('connect.incoming', { connectionId: 'c' })
  const first = await next(ws)
  const second = await next(ws)
  assert.equal(first.type, 'connect.request')
  assert.equal(second.type, 'connect.incoming', '第二帧丢了 —— 队列没生效')
})

test('先取帧不会影响后到的帧', async () => {
  const ws = attach(fakeSocket())
  const pending = next(ws)
  ws.push('pong', { n: 1 })
  assert.equal((await pending).type, 'pong')
  ws.push('pong', { n: 2 })
  assert.equal((await next(ws)).payload.n, 2)
})

test('超时返回 null，且不会吞掉之后到达的帧', async () => {
  const ws = attach(fakeSocket())
  assert.equal(await next(ws, 50), null)
  ws.push('ping', { n: 3 })
  // 超时的 waiter 必须被摘掉，否则它会吃掉下一帧。
  const after = await next(ws, 200)
  assert.equal(after?.payload.n, 3, '超时后到达的帧被扔掉了')
})

test('多个等待者按 FIFO 分配', async () => {
  const ws = attach(fakeSocket())
  const a = next(ws)
  const b = next(ws)
  ws.push('ping', { n: 'first' })
  ws.push('ping', { n: 'second' })
  assert.equal((await a).payload.n, 'first')
  assert.equal((await b).payload.n, 'second')
})
