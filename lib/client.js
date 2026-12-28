// dsh-peer — 出站拨号端
//
// 与 server.js 完全对称：同样两帧握手，同样把 Link 交出去。
// 差别只在「谁先说话」——这里是我们发 hello。
//
// 重连是 fire-and-forget 的：startDialer 立刻返回，之后在后台按退避重试，
// 直到 stop()。为什么会需要重连：对方重启 DSH、网络抖动、笔记本合盖再开。
// 调用方（hub.connect）用 status() 轮询来拿「握手成功 / 失败原因」。
//
// 认证放在 WebSocket 握手的 Authorization 头上 —— 浏览器 JS 无法设置该头，
// 这条顺带也说明了为什么这个协议不可能被网页冒充。

import { WebSocket } from 'ws'
import { randomBytes } from 'node:crypto'
import { PROTOCOL_PATH, PROTOCOL_VERSION, LIMITS, negotiate, normalizeLabel } from './protocol.js'
import { Link } from './link.js'

/** 重连退避上限。 */
const MAX_BACKOFF_MS = 8000

/**
 * 把用户给的 base URL 补成完整的握手地址。
 * 允许两种写法：ws://host:port 和 ws://host:port/peer/v1。
 * 后者原样使用，避免拼出 /peer/v1/peer/v1。
 */
function handshakeUrl(raw) {
  const text = String(raw).trim()
  const trimmed = text.endsWith('/') ? text.slice(0, -1) : text
  if (trimmed.endsWith(PROTOCOL_PATH)) return trimmed
  return `${trimmed}${PROTOCOL_PATH}`
}

/**
 * 拨号地址的入口校验：模型/人类给的 url 不可信，只允许 ws:// 或 wss://。
 * file:、http:、javascript: 之类在 WebSocket 构造函数里会以模糊错误失败，
 * 或者在旧实现里让 hub.connect 白等 25 秒轮询；这里提前给出明确拒绝。
 */
export function validatePeerUrl(raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (text === '') return { ok: false, reason: '缺少对端地址（需要 ws:// 或 wss:// 开头的 URL）' }
  let url
  try {
    url = new URL(text)
  } catch {
    return { ok: false, reason: '地址格式不对：需要 ws:// 或 wss:// 开头的 URL' }
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    return { ok: false, reason: `不支持的协议 ${url.protocol}：只允许 ws:// 或 wss://` }
  }
  if (url.username !== '' || url.password !== '') {
    return { ok: false, reason: '地址里不要带用户名/密码，令牌请放在 token 参数里' }
  }
  return { ok: true }
}

/**
 * 把底层错误翻译成人能照着修的一句话。
 * 这里的每一条都是实际踩过的：最常见的三种是「对端没装」「令牌拿错了」「只听回环」。
 */
function explain(raw) {
  const text = String(raw ?? '')
  if (text === '' || text === 'connecting' || text === 'closed') return text
  if (/ECONNREFUSED/i.test(text)) {
    return '那个地址上没有进程在听。对端必须也装了 dsh-peer 并且 autoListen 没关；'
      + '再核对 host/port 是否与对端的 listenHost/listenPort 一致（对端默认只听 127.0.0.1，跨机要改成具体网卡 IP）'
  }
  if (/ENOTFOUND|EAI_AGAIN/i.test(text)) {
    return '这个主机名解析不出来。换成对端 peer_status 里 reachable 给出的 IP 字面量'
  }
  if (/ETIMEDOUT|timed?\s?out/i.test(text)) {
    return '连上了但等不到回应：端口被防火墙挡了，或对端只听 127.0.0.1'
  }
  if (/401|UNAUTHORIZED/i.test(text)) {
    return '对端装了 dsh-peer，但令牌不对。要用**对端** identity.json 里的 token，不是本机那份'
  }
  if (/Unexpected server response:\s*4\d\d/i.test(text)) {
    return '那个端口上确实有 HTTP 服务，但它不是 dsh-peer 的握手端点——端口填错了'
  }
  if (/expected welcome|bad welcome/i.test(text)) {
    return '对端回了别的东西：这个端口被另一个服务占着，或者对端版本太旧'
  }
  if (/version mismatch|unsupported-version/i.test(text)) {
    return '两端 dsh-peer 的协议版本没有交集，把旧的那一端升级'
  }
  if (/welcome timeout/i.test(text)) {
    return '连上了、令牌也过了，但对端迟迟不发 welcome：对端的 dsh-peer 没加载成功'
  }
  if (/handshake ack mismatch/i.test(text)) {
    return '握手校验失败：对端 welcome 没有带回本次 hello 的 nonce —— 可能连到了别的服务或中间人，已断开'
  }
  return text
}

/**
 * @param options.url - 对端 base URL（ws://host:port）
 * @param options.token - 对端期望的令牌
 * @param options.localPeerId / options.localLabel - 我方身份
 * @param options.onCreate - (link) => void，握手通过后交付一次
 * @param options.onLost - (reason) => void，每次断开
 * @param options.retry - 是否自动重连，默认 true
 * @returns { status(): {connected, attempt, lastError}, stop(): void }
 */
export function startDialer(options) {
  const endpoint = handshakeUrl(options.url)
  const retry = options.retry !== false

  let ws
  let link
  let stopped = false
  let attempt = 0
  let lastError = 'connecting'
  let backoff = 500
  let retryTimer
  let welcomeTimer

  const status = () => ({
    connected: link !== undefined && link.alive,
    attempt,
    lastError,
  })

  function scheduleRetry() {
    if (stopped || !retry) return
    clearTimeout(retryTimer)
    retryTimer = setTimeout(connect, backoff)
    retryTimer.unref?.()
    // 退避翻倍，封顶。第一次失败不抖，立刻重试一次。
    backoff = Math.min(backoff * 2, MAX_BACKOFF_MS)
  }

  function teardown(reason) {
    clearTimeout(welcomeTimer)
    if (link !== undefined) {
      const current = link
      link = undefined
      // abort 会触发 onClosed，但那条回调属于上层会话，这里不用管。
      current.abort(reason)
    }
    if (ws !== undefined) {
      const socket = ws
      ws = undefined
      try {
        socket.removeAllListeners()
        socket.terminate()
      } catch {
        // 已经死了。
      }
    }
  }

  function fail(reason) {
    lastError = explain(reason)
    teardown(reason)
    options.onLost?.(lastError)
    scheduleRetry()
  }

  function connect() {
    if (stopped) return
    attempt += 1
    lastError = 'connecting'
    let sentNonce

    let socket
    try {
      socket = new WebSocket(endpoint, {
        maxPayload: LIMITS.maxFrameBytes,
        headers: { authorization: `Bearer ${options.token}` },
      })
    } catch (error) {
      // 构造阶段就炸，说明 URL 本身不合法 —— 重试没有意义。
      lastError = explain(error?.message ?? error)
      options.onLost?.(lastError)
      return
    }
    ws = socket

    socket.on('error', error => {
      if (stopped) return
      // 'error' 之后一定跟 'close'，但 close 不带原因，所以在这里记下来。
      fail(error?.message ?? String(error))
    })

    socket.on('close', () => {
      if (stopped) return
      if (socket !== ws) return
      fail(lastError === 'connecting' ? 'closed' : lastError)
    })

    socket.on('open', () => {
      if (stopped || socket !== ws) return
      sentNonce = randomBytes(8).toString('hex')
      try {
        socket.send(JSON.stringify({
          t: 'hello',
          v: [PROTOCOL_VERSION],
          peerId: options.localPeerId,
          label: options.localLabel,
          nonce: sentNonce,
        }))
      } catch (error) {
        fail(error?.message ?? String(error))
        return
      }

      // 对端可能卡在 welcome 之前，别无限等。
      welcomeTimer = setTimeout(() => {
        if (link !== undefined) return
        fail('welcome timeout')
      }, 10000)
      welcomeTimer.unref?.()
    })

    socket.on('message', raw => {
      if (stopped || socket !== ws) return
      let frame
      try {
        frame = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'))
      } catch {
        fail('bad welcome')
        return
      }
      if (!frame || typeof frame !== 'object') {
        fail('bad welcome')
        return
      }
      if (frame.t === 'error') {
        fail(typeof frame.code === 'string' ? frame.code : 'peer error')
        return
      }
      if (frame.t !== 'welcome') {
        // 握手阶段只认 welcome。
        fail('expected welcome')
        return
      }
      // welcome 必须原样回显本次 hello 的 nonce，把回放/错位/冒充端点挡在门外。
      if (typeof frame.ack !== 'string' || frame.ack !== sentNonce) {
        fail('handshake ack mismatch')
        return
      }
      const version = negotiate([frame.v])
      if (version === undefined) {
        fail('version mismatch')
        return
      }
      clearTimeout(welcomeTimer)

      // 握手完成，把这条 socket 交给 Link —— 之后所有帧都由它处理，
      // 这里必须摘掉自己的监听，否则第二个 message 处理器会抢帧。
      socket.removeAllListeners('message')
      socket.removeAllListeners('error')
      socket.removeAllListeners('close')

      backoff = 500
      lastError = ''
      link = new Link(socket, {
        role: 'dialer',
        linkId: typeof frame.linkId === 'string' ? frame.linkId : `d-${Date.now().toString(36)}`,
        peerId: typeof frame.peerId === 'string' ? frame.peerId : 'unknown',
        peerLabel: normalizeLabel(frame.label, normalizeLabel(frame.peerId, 'peer')),
        localLabel: options.localLabel,
        onSay: undefined,
        onClosed: reason => {
          link = undefined
          options.onLost?.(reason)
          scheduleRetry()
        },
      })

      // Link 自己接管了 close/error，所以重连由 onClosed 驱动。
      options.onCreate?.(link)
    })
  }

  connect()

  return {
    status,
    stop() {
      stopped = true
      clearTimeout(retryTimer)
      clearTimeout(welcomeTimer)
      teardown('dialer stopped')
    },
  }
}
