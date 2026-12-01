/**
 * 隧道端点：host 申请一条隧道，然后拨号上来。
 *
 * ## 两步为什么分开
 *
 *     POST /api/webauthn/tunnels/:id/connect-token   ← 用一个**长期**设备 token 换一张**一次性**凭证
 *     WS   /api/webauthn/tunnels/:id/connect         ← 用那张凭证拨号
 *
 * 分开的理由是「拨号这一步不该带长期凭证」：WS 连接会被重连、会被日志记录，
 * 而拿到它的一方不该因此长期持有那个机器在网络上的身份。
 *
 * ## 与上游的形状差异
 *
 * 上游返回 `url` 是个子域名（`<id>.tun.4ba.io`）。**我们不要子域名** ——
 * 用户永远访问同一个地址，**「连哪台 host」由 passkey 的 userHandle 决定**
 * （见 `src/host-id.js`）。
 *
 * 所以这里的 `url` 是固定值，浏览器端根本不需要它 —— 它只被 host 用来自检。
 */
import { WebSocketServer } from 'ws'
import { decodeFrame } from '../vendor/hostc/dist/protocol/index.js'
import { HostTunnel, newTunnelId } from './tunnel.js'

/**
 * @param {import('node:http').Server} httpServer
 * @param {object} options
 * @param {(token: string) => { deviceId: string, role: string } | undefined} options.authenticateAccessToken
 * @param {import('./tunnel-registry.js').TunnelRegistry} options.registry
 * @param {import('./tunnel-tokens.js').TunnelTokens} options.tokens
 * @param {string} options.publicOrigin  浏览器访问的那个地址（固定，不带子域名）
 * @param {(hostId: string) => string | undefined} options.userHandleFor
 *   从 hostId 算 userHandle —— 由调用方注入，避免这一层依赖 passkey 的实现。
 * @param {(message: string, detail?: unknown) => void} [options.log]
 */
export function attachTunnelRoutes(httpServer, {
  authenticateAccessToken, registry, tokens, publicOrigin, userHandleFor, log = () => {},
}) {
  // **WS 走 upgrade**：与主控连接分开一个 path，互不干扰。
  const wss = new WebSocketServer({ noServer: true })

  httpServer.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://placeholder')
    const match = /^\/api\/webauthn\/tunnels\/([^/]+)\/connect$/.exec(url.pathname)
    if (match === null) return // 不是我们的路径：让别的 handler 处理
    wss.handleUpgrade(req, socket, head, (ws) => {
      onDial(ws, match[1], req)
    })
  })

  /** host 拨号上来。 */
  function onDial(ws, tunnelId, req) {
    // **只认 Bearer**，不认 query 里的 token —— query 会进日志、进 Referer。
    const header = req.headers.authorization ?? ''
    const presented = header.startsWith('Bearer ') ? header.slice(7) : ''
    const granted = tokens.consume(presented)
    if (granted === undefined) {
      // **1008 = policy violation**，客户端能据此区分「凭证不对」与「网络断了」。
      ws.close(1008, 'TUNNEL_TOKEN_INVALID')
      log('隧道拨号被拒', { tunnelId, reason: 'token' })
      return
    }

    const tunnel = new HostTunnel(ws, {
      userHandle: granted.userHandle,
      hostId: granted.hostId,
      log,
    })
    // **凭证里说你是谁，你就得是谁**：tunnelId 是申请时发的，这里核对一次，
    // 免得「用 A 的凭证拨 B 的隧道」。
    if (tunnelId !== granted.tunnelId) {
      ws.close(1008, 'TUNNEL_ID_MISMATCH')
      log('隧道拨号被拒', { tunnelId, reason: 'id-mismatch' })
      return
    }

    // **把实例一起登记**：路由层拿到之后直接 forward，不必再查一次。
    registry.attach(granted.userHandle, granted.hostId, ws, tunnel)
    log('隧道已建立', { hostId: granted.hostId, tunnelId })

    ws.on('message', (data) => {
      let frame
      try {
        frame = decodeTunnelFrame(data)
      } catch {
        // **解不开就关**：帧协议错了，继续下去只会越错越远。
        ws.close(1002, 'PROTOCOL_ERROR')
        return
      }
      tunnel.onFrame(frame)
    })

    ws.on('close', () => {
      registry.detach(ws)
      tunnel.destroy()
      log('隧道断开', { hostId: granted.hostId })
    })

    ws.on('error', () => {
      // close 会跟着来，那里做清理。
    })
  }

  /**
   * `POST /api/webauthn/tunnels` —— host 申请一条隧道。
   *
   * 返回与上游 `CreateTunnelResponse` 同形状的四个字段，
   * 但 `url` 是固定值（我们没有子域名）。
   */
  async function handleCreate(req, res, json) {
    const header = req.headers.authorization ?? ''
    const accessToken = header.startsWith('Bearer ') ? header.slice(7) : ''
    const device = authenticateAccessToken(accessToken)
    if (device === undefined) return json(res, 401, { error: { code: 'AUTH_INVALID' } })
    if (device.role !== 'host') {
      // **只有 host 能开隧道** —— client 是消费方，不是提供方。
      return json(res, 403, { error: { code: 'HOST_REQUIRED' } })
    }

    const userHandle = userHandleFor(device.deviceId)
    if (userHandle === undefined) {
      return json(res, 400, { error: { code: 'NO_CREDENTIAL' } })
    }

    const tunnelId = newTunnelId()
    const token = tokens.issue({ hostId: device.deviceId, userHandle, tunnelId })
    log('隧道已申请', { hostId: device.deviceId, tunnelId })

    return json(res, 200, {
      id: tunnelId,
      // **固定值**：没有子域名，浏览器永远访问同一个地址。
      url: publicOrigin,
      connectUrl: `${publicOrigin.replace(/^http/, 'ws')}/api/webauthn/tunnels/${tunnelId}/connect`,
      token,
    })
  }

  return { handleCreate, close: () => wss.close() }
}

/** 帧解码。`ws` 给的是 Buffer；`decodeFrame` 要 Uint8Array。 */
function decodeTunnelFrame(data) {
  return decodeFrame(new Uint8Array(data))
}
