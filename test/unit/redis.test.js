/**
 * 最小 Redis 客户端。
 *
 * **不连真 Redis** —— 这里测的是协议解析与错误处理，而那些正是
 * 自己实现容易错的地方。真连接由集成测试覆盖（有 Redis 时）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { RedisBackend } from '../../src/redis.js'

/** 参数列表 → RESP 文本（给了 responder 一个统一的输入）。 */
function rebuild(args) {
  let out = `*${args.length}\r\n`
  for (const arg of args) out += `$${Buffer.byteLength(arg)}\r\n${arg}\r\n`
  return out
}

/** 把一条 RESP 数组命令解析成参数列表。 */
function parseCommand(text) {
  const lines = text.split('\r\n')
  if (!lines[0]?.startsWith('*')) return undefined
  const count = Number(lines[0].slice(1))
  const args = []
  // **从 1 开始**：lines[0] 是 *n，lines[1] 才是第一个参数的长度
  let i = 1
  for (let n = 0; n < count; n += 1) {
    if (lines[i] === undefined) return undefined
    const len = Number(lines[i].slice(1))
    if (Number.isNaN(len)) return undefined
    args.push(lines[i + 1] ?? '')
    i += 2
    void len
  }
  return args
}

/** 一个假 Redis 服务器：按预设脚本回话。 */
async function fakeRedis(responder) {
  const server = net.createServer((socket) => {
    let buffer = ''
    socket.on('data', (data) => {
      buffer += data.toString('utf8')
      // **TCP 会分片** —— 攒够一条完整命令再回话。
      // 假服务器如果假设「一次到齐」，测到的就只是它的假设。
      const args = parseCommand(buffer)
      if (args === undefined) return
      buffer = ''
      const replies = responder(buffer.length === 0 ? rebuild(args) : buffer)
      for (const reply of replies) socket.write(reply)
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { server, url: `redis://127.0.0.1:${server.address().port}` }
}

test('SET 之后 GET 拿回同一个对象', async () => {
  const store = new Map()
  // **按 RESP 真解析命令**，不用字符串切片 —— 切片的索引很脆，
  // 而那样测到的只是「假服务器对不对」。
  const { server, url } = await fakeRedis((text) => {
    const args = parseCommand(text)
    if (args === undefined) return []
    if (args[0] === 'SET') { store.set(args[1], args[2]); return ['+OK\r\n'] }
    if (args[0] === 'GET') {
      const value = store.get(args[1])
      if (value === undefined) return ['$-1\r\n']
      return [`$${Buffer.byteLength(value)}\r\n${value}\r\n`]
    }
    if (args[0] === 'PING') return ['+PONG\r\n']
    return ['+OK\r\n']
  })
  const redis = new RedisBackend({ url })
  await redis.connect()
  try {
    await redis.set('k', { a: 1 }, 60000)
    assert.deepEqual(await redis.get('k'), { a: 1 })
  } finally { redis.close(); server.close() }
})

test('**键不存在返回 undefined**，与「连不上」区分开', async () => {
  const { server, url } = await fakeRedis(() => ['$-1\r\n'])
  const redis = new RedisBackend({ url })
  await redis.connect()
  try {
    assert.equal(await redis.get('missing'), undefined)
  } finally { redis.close(); server.close() }
})

test('**Redis 回错误 → 抛异常**，不是当普通字符串', async () => {
  const { server, url } = await fakeRedis(() => ['-ERR unknown command\r\n'])
  const redis = new RedisBackend({ url })
  await redis.connect()
  try {
    await assert.rejects(() => redis.get('k'), /ERR unknown command/)
  } finally { redis.close(); server.close() }
})

test('**连接断了 → 等待中的请求被 reject**，不是永远挂着', async () => {
  const { server, url } = await fakeRedis(() => []) // 永不回话
  const redis = new RedisBackend({ url })
  await redis.connect()
  const pending = redis.get('k')
  // 等一会儿再断，确保请求已经发出
  await new Promise((r) => setTimeout(r, 30))
  redis.socket.destroy()
  // **不能静默：断连必须让等待者知道**
  await assert.rejects(pending, /断开|未连接|socket/i)
  redis.close(); server.close()
})

test('PING 拿回 true', async () => {
  const { server, url } = await fakeRedis(() => ['+PONG\r\n'])
  const redis = new RedisBackend({ url })
  await redis.connect()
  try {
    assert.equal(await redis.ping(), true)
  } finally { redis.close(); server.close() }
})

test('存进去的不是 JSON → 抛，不当作没找到', async () => {
  const { server, url } = await fakeRedis(() => ['$5\r\nhello\r\n'])
  const redis = new RedisBackend({ url })
  await redis.connect()
  try {
    // 这说明有别的东西写过这个键 —— 要大声说出来。
    await assert.rejects(() => redis.get('k'), /不是 JSON/)
  } finally { redis.close(); server.close() }
})

test('连不上时 connect 抛错', async () => {
  const redis = new RedisBackend({ url: 'redis://127.0.0.1:1', connectTimeoutMs: 500 })
  await assert.rejects(() => redis.connect())
})
