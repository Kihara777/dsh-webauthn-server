/**
 * client 身份扩展：**两端都报能力才带，否则一个字不多**。
 *
 * 2026-11-29 她要求「三端同步兼容这一扩展」。所以关键性质是：
 * **旧端不会被它打断。** 而这一层最容易错的方式不是「没实现」，
 * 是「不管对面支不支持都发」——那样旧 host 收到未知字段，
 * 而 schema 会静默剥掉它，于是「装了新中继」看起来没问题、实际没生效。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CLIENT_ASSERTION_CAPABILITY } from '../../src/gateway.js'

test('能力名固定 —— 三端靠这个字符串对齐', () => {
  // **改这个字符串等于改协议**：三端必须同时改，否则退化成「谁都不启用」。
  assert.equal(CLIENT_ASSERTION_CAPABILITY, 'client-assertion.v1')
})

test('名字里带版本号 —— 将来改语义时能并存', () => {
  assert.match(CLIENT_ASSERTION_CAPABILITY, /\.v\d+$/)
})

test('**两端都报能力才带断言** —— 旧端一个字不多', async () => {
  // 这是这一层最要紧的判据。用真 harness 走一遍三条 hello。
  const { createHarness } = await import('../support/harness.js')
  const harness = await createHarness()
  try {
    const HOST = '01JGXQ00000000000000000CBA1'
    const CLIENT = '01JGXQ00000000000000000CBA2'
    const { join } = await import('../support/ws.js')
    const { send, next } = await import('../support/ws.js')

    // ① host 报能力，client **不报**
    const host = await join(harness, HOST, 'host', { capabilities: [CLIENT_ASSERTION_CAPABILITY] })
    const clientOld = await join(harness, CLIENT, 'client', { capabilities: [] })
    send(clientOld, 'connect.request', { hostDeviceId: HOST, preferredTransports: ['relay'], capabilities: [] })
    const inc1 = await next(host)
    assert.equal(inc1.type, 'connect.incoming')
    // **client 没报能力 → 不带断言**
    assert.equal(inc1.payload.clientAssertion, undefined, 'client 没报能力却带了断言')

    // ② 反过来：client 报，host 不报
    const HOST2 = '01JGXQ00000000000000000CBA3'
    const host2 = await join(harness, HOST2, 'host', { capabilities: [] })
    const clientNew = await join(harness, '01JGXQ00000000000000000CBA4', 'client', {
      capabilities: [CLIENT_ASSERTION_CAPABILITY],
    })
    send(clientNew, 'connect.request', { hostDeviceId: HOST2, preferredTransports: ['relay'], capabilities: [] })
    const inc2 = await next(host2)
    assert.equal(inc2.payload.clientAssertion, undefined, 'host 没报能力却带了断言')
  } finally {
    await harness.close()
  }
})
