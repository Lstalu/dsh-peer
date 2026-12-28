// dsh-peer — 一条已建立的链路
//
// listener 侧（我们接进来的连接）和 dialer 侧（我们主动连出去的连接）共用它。
// 差异只在握手谁先说话，链路本身完全同构。
//
// 挥手实现的是「半关」：任何一方发 fin 只表示「我不再发新东西了」，
// 另一方仍可以继续发，直到它也发 fin。这是四次挥手真正值钱的地方 ——
// 否则一方说「完了」，另一方手上还没说完的话就丢了。

import { LIMITS, encode, clampSay } from './protocol.js'

const CODE_NORMAL = 1000
const CODE_GOING_AWAY = 1001

export class Link {
  /**
   * @param ws - 已 upgrade 完成的 WebSocket
   * @param options.role - 'listener' | 'dialer'
   * @param options.peerId / peerLabel - 对端身份
   * @param options.localLabel - 我方标签
   * @param options.onSay - (text) => void，收到对端正文
   * @param options.onClosed - (reason) => void，链路终结（只会调一次）
   */
  constructor(ws, options) {
    this.ws = ws
    this.id = options.linkId
    this.role = options.role
    this.peerId = options.peerId
    this.peerLabel = options.peerLabel
    this.localLabel = options.localLabel
    this.openedAt = Date.now()

    // 对端的真实网络地址。listener 侧是来连的那台机器，
    // dialer 侧是我们连过去的那台 —— 两边都从 socket 上取，语义一致。
    // ws 的 _socket 是私有的，但握手完成后它一定在，而且要拿到真实端口只有这一条路：
    // 对端自己报的地址不可信，DNS 解析出的地址也可能和实际连的不是一个。
    const socket = ws._socket ?? {}
    this.remoteAddress = options.remoteAddress ?? socket.remoteAddress ?? ''
    this.remotePort = options.remotePort ?? socket.remotePort ?? 0
    this.localAddress = socket.localAddress ?? ''
    this.localPort = socket.localPort ?? 0

    this.localFin = false
    this.remoteFin = false
    this.finAckOk = false
    this.finished = false
    this.lastSeen = Date.now()
    this.violations = 0
    this.lastError = ''

    this.onSay = options.onSay
    this.onClosed = options.onClosed
    this.onViolation = options.onViolation

    ws.on('message', data => this.#onMessage(data))
    ws.on('close', (code, reason) => this.#finish(`socket closed (${code}${reason?.length ? `: ${reason}` : ''})`))
    ws.on('error', err => this.#finish(`socket error: ${err?.message ?? err}`))

    this.heartbeat = setInterval(() => this.#tick(), LIMITS.heartbeatMs)
    this.heartbeat.unref?.()
  }

  get alive() {
    return !this.finished && this.ws.readyState === 1
  }

  #tick() {
    if (this.finished) return
    if (Date.now() - this.lastSeen > LIMITS.idleTimeoutMs) {
      this.#finish('idle timeout')
      return
    }
    this.send({ t: 'ping', at: Date.now() })
  }

  #violation(reason) {
    this.violations += 1
    this.onViolation?.(reason)
    // 坏帧不立刻拆（可能只是一次误发），但反复违约说明对端坏了/在乱发，拆掉。
    if (this.violations >= 5) this.#finish(`protocol violation: ${reason}`)
  }

  #onMessage(data) {
    this.lastSeen = Date.now()
    const text = typeof data === 'string' ? data : data.toString('utf8')
    // 这里不做 JSON 解析以外的宽容：坏帧直接算违规，交给上层累计。
    let frame
    try {
      frame = JSON.parse(text)
    } catch {
      this.#violation('malformed frame')
      return
    }
    if (!frame || typeof frame !== 'object' || typeof frame.t !== 'string') {
      this.#violation('frame without type')
      return
    }
    switch (frame.t) {
      case 'say': {
        // 关键：本端发过 fin **不**代表不再接收。
        // 半关的意义就是「我不说了，但你说的我还听着」。
        // 这里若按 localFin 丢帧，正是四次挥手要解决的那个问题 —— 自己把坑挖回来。
        if (this.finished) return
        // 对端正文进 LLM 上下文前必须限长：一帧可到 maxFrameBytes（256 KiB），
        // 原文灌进会话既贵又容易把上下文打爆。clampSay 截到 maxSayChars 并附标记。
        if (typeof frame.text === 'string' && frame.text !== '') this.onSay?.(clampSay(frame.text), frame.id)
        return
      }
      case 'fin': {
        this.remoteFin = true
        if (!this.localFin) this.#sendFin()
        this.send({ t: 'finack', id: frame.id })
        this.#maybeFinish()
        return
      }
      case 'finack': {
        this.finAckOk = true
        this.#maybeFinish()
        return
      }
      case 'bye': {
        this.#finish('peer said bye', CODE_NORMAL)
        return
      }
      case 'ping': {
        this.send({ t: 'pong', at: frame.at })
        return
      }
      case 'pong':
        return
      case 'error': {
        // 对端报错不代表链路坏了，记下就好。
        this.lastError = typeof frame.code === 'string' ? frame.code : 'unknown'
        return
      }
      default:
        // 未知帧类型静默忽略 —— 前向兼容。
        return
    }
  }

  #sendFin() {
    if (this.localFin) return
    this.localFin = true
    this.send({ t: 'fin', id: this.id })
    // 对端可能在挥手途中消失，别无限等。
    this.finTimer = setTimeout(() => this.#finish('fin timeout'), LIMITS.finAckMs)
    this.finTimer.unref?.()
  }

  #maybeFinish() {
    if (this.finished) return
    if (this.localFin && this.remoteFin && this.finAckOk) {
      this.send({ t: 'bye', id: this.id })
      this.#finish('handshake complete', CODE_NORMAL)
    }
  }

  send(frame) {
    if (this.finished || this.ws.readyState !== 1) return false
    try {
      this.ws.send(encode(frame))
      return true
    } catch {
      return false
    }
  }

  /** 主动关链：走完整挥手，超时强拆。 */
  shutdown() {
    if (this.finished) return
    this.#sendFin()
    this.#maybeFinish()
  }

  /** 立刻拆，不挥手（用于本端插件卸载或对端违约）。 */
  abort(reason) {
    this.#finish(reason ?? 'aborted', CODE_NORMAL)
  }

  #finish(reason, code = CODE_GOING_AWAY) {
    if (this.finished) return
    this.finished = true
    clearInterval(this.heartbeat)
    if (this.finTimer) clearTimeout(this.finTimer)
    try {
      if (this.ws.readyState === 1) this.ws.close(code)
      else if (this.ws.readyState === 0) this.ws.terminate()
    } catch {
      // 已经死了，无所谓。
    }
    this.onClosed?.(reason)
  }
}
