// dsh-peer — 监听端
//
// 独立 http.createServer，不碰 GUI 的 ctx.webServer。
// 理由：GUI 的 webServer 受 Host fence / trusted-host 约束，跨机来连会被拒；
// 而且它跟界面同生共死，我们不想让 peer 链路被界面重启牵动。
//
// 认证只认 Authorization: Bearer <token>。
// 浏览器 JS 无法给 WebSocket 握手加自定义头，这条同时也把「网页打进来」的路关掉了。

import { createServer } from 'node:http'
import { WebSocketServer } from 'ws'
import { PROTOCOL_PATH, PROTOCOL_VERSION, LIMITS, negotiate, normalizeLabel } from './protocol.js'
import { bearer, tokenEquals } from './identity.js'
import { Link } from './link.js'

/**
 * @param options.host / options.port - 监听地址
 * @param options.token - 期望的令牌
 * @param options.localLabel - 本机标签
 * @param options.onCreate - (link) => void，握手通过后交付
 * @returns { close(): Promise<void>, port: number }
 */
export function startListener(options) {
  const { token, localLabel } = options

  const server = createServer((req, res) => {
    // 只提供一个探活端点，别的一律拒绝 —— 不暴露任何信息。
    if (req.method === 'GET' && req.url === `${PROTOCOL_PATH}/health`) {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ ok: true, v: PROTOCOL_VERSION }))
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain', 'cache-control': 'no-store' })
    res.end('not found')
  })

  const wss = new WebSocketServer({ noServer: true, maxPayload: LIMITS.maxFrameBytes })

  server.on('upgrade', (req, socket, head) => {
    // 恶意/畸形请求行会让 new URL 抛错；upgrade 回调里抛出是未捕获异常，
    // 会打断整个进程（或留下悬挂 socket）。这里按坏请求直接丢掉。
    socket.on?.('error', () => {})
    let url
    try {
      url = new URL(req.url ?? '/', 'http://placeholder')
    } catch {
      socket.destroy()
      return
    }
    if (url.pathname !== PROTOCOL_PATH) {
      socket.destroy()
      return
    }
    const presented = bearer(req.headers)
    if (!tokenEquals(presented, token)) {
      // 401 而不是 101，让对端能区分「令牌错」和「网络断」。
      socket.write('HTTP/1.1 401 Unauthorized\r\nconnection: close\r\ncontent-length: 0\r\n\r\n')
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, ws => {
      wss.emit('connection', ws, req)
    })
  })

  wss.on('connection', (ws, req) => {
    // 第一条帧必须是 hello，且要快 —— 拖太久就断，防占坑。
    const gate = setTimeout(() => {
      try {
        ws.close(1008, 'hello timeout')
      } catch {
        // 已经断了。
      }
    }, 10000)
    gate.unref?.()

    const onFirst = raw => {
      clearTimeout(gate)
      ws.off('message', onFirst)

      let frame
      try {
        frame = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'))
      } catch {
        ws.close(1002, 'bad hello')
        return
      }
      if (!frame || typeof frame !== 'object' || Array.isArray(frame) || frame.t !== 'hello') {
        ws.close(1002, 'expected hello')
        return
      }
      // nonce 由 dialer 生成、listener 在 welcome.ack 里原样回显；dialer 校验它，
      // 把「连上的是一个没有认真处理 hello 的端点 / 错位的 welcome」挡在门外。
      if (typeof frame.nonce !== 'string' || frame.nonce.length === 0 || frame.nonce.length > 128) {
        ws.close(1002, 'bad hello nonce')
        return
      }
      const version = negotiate(frame.v)
      if (version === undefined) {
        ws.send(JSON.stringify({ t: 'error', code: 'unsupported-version' }))
        ws.close(1002, 'version mismatch')
        return
      }

      const linkId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
      const peerLabel = normalizeLabel(frame.label, normalizeLabel(frame.peerId, 'peer'))

      ws.send(JSON.stringify({
        t: 'welcome',
        v: version,
        peerId: options.localPeerId,
        label: localLabel,
        linkId,
        ack: frame.nonce,
      }))

      const link = new Link(ws, {
        role: 'listener',
        linkId,
        peerId: typeof frame.peerId === 'string' ? frame.peerId : 'unknown',
        peerLabel,
        localLabel,
        // 这条连接的对端地址来自 socket，不是对端自己报的（后者可以随便写）。
        remoteAddress: req.socket?.remoteAddress ?? '',
        remotePort: req.socket?.remotePort ?? 0,
        onSay: options.onSay,
        onClosed: options.onClosed,
      })
      options.onCreate?.(link)
    }

    ws.on('message', onFirst)
  })

  return {
    server,
    wss,
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(options.port, options.host, () => {
          server.off('error', reject)
          resolve(server.address())
        })
      })
    },
    close() {
      return new Promise(resolve => {
        for (const client of wss.clients) {
          try {
            client.terminate()
          } catch {
            // 已经死了。
          }
        }
        wss.close(() => {
          // 重载期端口可能还被旧连接占着，主动掐掉。
          server.closeAllConnections?.()
          server.close(() => resolve())
        })
      })
    },
  }
}
