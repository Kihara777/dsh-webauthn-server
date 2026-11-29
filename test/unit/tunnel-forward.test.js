/**
 * 隧道转发：把一条 HTTP 请求编成帧，再把回来的帧还原成响应。
 *
 * 这一层没有真实 socket —— 用一个假 WebSocket 记录发出去的帧，
 * 再手工灌回帧去观察 res 的动作。**它测的是翻译，不是网络。**
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { HostTunnel } from '../../src/tunnel.js'
import { FrameType, decodeFrame, encodeFrame } from '../../vendor/hostc/dist/protocol/index.js'

/** 假的 ws：记录发出的每一帧，可以手工灌入。 */
function fakeSocket() {
  const sent = []
  return {
    readyState: 1,
    sent,
    send(bytes) { sent.push(decodeFrame(new Uint8Array(bytes))) },
    close() { this.readyState = 3 },
  }
}

/** 假的 res：记录 writeHead / write / end。 */
function fakeRes() {
  const calls = { head: [], writes: [], ended: false }
  // **必须真的继承 EventEmitter**：tunnel.js 用了 res.on('close')，
  // 而 Object.assign 出来的普通对象没有 on。
  const res = new EventEmitter()
  res.headersSent = false
  res.writableEnded = false
  res.writeHead = (status, headers) => { calls.head.push({ status, headers }); res.headersSent = true }
  res.write = (chunk) => { calls.writes.push(Buffer.from(chunk)) }
  res.end = () => { calls.ended = true; res.writableEnded = true }
  res.calls = calls
  return res
}

function fakeReq(url = '/api/sessions', method = 'GET') {
  // 同理：tunnel.js 用了 req.on('data'|'end')。
  const req = new EventEmitter()
  req.url = url
  req.method = method
  req.headers = { host: 'dsh.g41.moe', accept: 'text/html' }
  return req
}

test('GET 请求编成 Open + End 两帧', () => {
  const socket = fakeSocket()
  const tunnel = new HostTunnel(socket, { userHandle: 'UH', hostId: 'h' })
  void tunnel.forward(fakeReq(), fakeRes())

  assert.equal(socket.sent.length, 2)
  assert.equal(socket.sent[0].type, FrameType.Open)
  const open = JSON.parse(new TextDecoder().decode(socket.sent[0].payload))
  assert.equal(open.method, 'GET')
  // **路径原样转** —— 改写会让 webui 里那些绝对路径引用全部失效。
  assert.equal(open.path, '/api/sessions')
  assert.equal(open.body, false)
  assert.equal(socket.sent[1].type, FrameType.End)
})

test('逐跳头不转发', () => {
  const socket = fakeSocket()
  const tunnel = new HostTunnel(socket, { userHandle: 'UH', hostId: 'h' })
  const req = fakeReq()
  req.headers['connection'] = 'keep-alive'
  req.headers['transfer-encoding'] = 'chunked'
  void tunnel.forward(req, fakeRes())
  const open = JSON.parse(new TextDecoder().decode(socket.sent[0].payload))
  const names = open.headers.map(([n]) => n.toLowerCase())
  assert.equal(names.includes('connection'), false, 'connection 被转发了')
  assert.equal(names.includes('transfer-encoding'), false, 'transfer-encoding 被转发了')
})

test('HEAD 帧定响应码与头，Promise 在那一刻 resolve', async () => {
  const socket = fakeSocket()
  const tunnel = new HostTunnel(socket, { userHandle: 'UH', hostId: 'h' })
  const res = fakeRes()
  const done = tunnel.forward(fakeReq(), res)

  const streamId = socket.sent[0].stream
  tunnel.onFrame({
    type: FrameType.Head,
    stream: streamId,
    payload: new TextEncoder().encode(JSON.stringify({
      status: 200, headers: [['content-type', 'text/html']], body: true,
    })),
  })
  await done // **不等 body 就已经 resolve 了**
  assert.equal(res.calls.head.length, 1)
  assert.equal(res.calls.head[0].status, 200)
})

test('Data 帧写进响应体，End 帧结束响应', () => {
  const socket = fakeSocket()
  const tunnel = new HostTunnel(socket, { userHandle: 'UH', hostId: 'h' })
  const res = fakeRes()
  void tunnel.forward(fakeReq(), res)
  const streamId = socket.sent[0].stream

  tunnel.onFrame({ type: FrameType.Head, stream: streamId, payload: new TextEncoder().encode(JSON.stringify({ status: 200, headers: [], body: true })) })
  tunnel.onFrame({ type: FrameType.Data, stream: streamId, payload: new TextEncoder().encode('hello') })
  tunnel.onFrame({ type: FrameType.End, stream: streamId })
  assert.equal(res.calls.writes.length, 1)
  assert.equal(res.calls.writes[0].toString(), 'hello')
  assert.equal(res.calls.ended, true)
})

test('**未知 stream 的帧不抛** —— Reset 之后再来的帧是正常的', () => {
  const socket = fakeSocket()
  const tunnel = new HostTunnel(socket, { userHandle: 'UH', hostId: 'h' })
  assert.doesNotThrow(() => {
    tunnel.onFrame({ type: FrameType.Data, stream: 999, payload: new Uint8Array() })
  })
})

test('不支持的方法直接 405，不发帧', () => {
  const socket = fakeSocket()
  const tunnel = new HostTunnel(socket, { userHandle: 'UH', hostId: 'h' })
  const res = fakeRes()
  void tunnel.forward(fakeReq('/', 'TRACE'), res)
  assert.equal(socket.sent.length, 0)
})

test('隧道断了：挂着的响应以 502 结束，而不是永远挂着', () => {
  const socket = fakeSocket()
  const tunnel = new HostTunnel(socket, { userHandle: 'UH', hostId: 'h' })
  const res = fakeRes()
  void tunnel.forward(fakeReq(), res)
  tunnel.destroy()
  assert.equal(res.calls.head[0].status, 502)
  assert.equal(res.calls.ended, true)
})

test('stream id 单调递增且回绕到 1', () => {
  const socket = fakeSocket()
  const tunnel = new HostTunnel(socket, { userHandle: 'UH', hostId: 'h' })
  void tunnel.forward(fakeReq(), fakeRes())
  void tunnel.forward(fakeReq(), fakeRes())
  assert.deepEqual(socket.sent.filter((f) => f.type === FrameType.Open).map((f) => f.stream), [1, 2])
  // 故意推到边界
  tunnel.nextStreamId = 0xffffffff
  void tunnel.forward(fakeReq(), fakeRes())
  assert.equal(tunnel.nextStreamId, 1)
})
