// dsh-peer — 插件入口
//
// 架构一句话：本插件在自己的 fiber 里起一个独立监听器 + 若干出站连接；
// 每条链路派生一个专用 DSH 会话，该会话的 agent 就是对端 agent 的对话对象。
//
// 会话里的往来走的是 DSH 自己的事件流，不是我们的协议帧 ——
// 我们只在两头做转写：出去时从 assistant/message 抽 text，
// 进来时包成 user/message 注入。协议帧只是两条 DSH 之间的信封。

import Schema from '@deepseek-ai/schemastery'
import { isAbsolute, join } from 'node:path'

import { PROTOCOL_VERSION, normalizeLabel } from './protocol.js'
import { resolveStateDir, loadIdentity, defaultLabel, lanAddresses } from './identity.js'
import { startListener } from './server.js'
import { startDialer, validatePeerUrl } from './client.js'
import { PeerSession } from './session.js'
import { registerTools } from './tools.js'

export const name = 'dsh-peer'
// webServer 必须写进来，不能用 ctx.get('webServer') 碰运气：
// Cordis 只有在 inject 表里声明过的服务才会「等它就绪再启动本 fiber」。
// 不声明的话，DSH 冷启动时本插件常常先于 webServer 完成，ctx.get 当场返回
// undefined，面板路由就被静默跳过 —— 表现成 7801 在听、面板却 HTTP 404。
// 手工重载一次又好了，因为那时 webServer 早已就绪。这个 bug 只在冷启动复现。
export const inject = ['agents', 'tools', 'systemPrompt', 'workingDirectory', 'webServer']

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost'])

/** 浏览器面板要轮询的只读端点。挂在 ctx.webServer 上，与界面同源。 */
// 为什么是 /peer/panel 而不是 /peer：webServer 按 path 字符串查重，
// 但匹配时「最长前缀优先」。早期版本裸调 register 时没把 disposer 交给
// ctx.effect，那条 /peer 前缀永远摘不掉；新 fiber 若还用 /peer 会直接抛
// duplicate，而若降级跳过，面板就会打到旧闭包上、读到旧 fiber 的空 Map
// （表现成「链路明明在，面板却说没有」）。用一个更长的前缀即可压过它。
const PANEL_ROUTE = '/peer/panel'

/**
 * 同源防护。这是只读接口，但它会把本机的网卡地址和链路拓扑吐出去，
 * 浏览器里任何一个网页都能向 127.0.0.1 发请求，所以照样要挡跨源。
 * @param req - Node 请求对象
 * @returns 是否允许
 */
function isSameOrigin(req) {
  const origin = req.headers['origin']
  if (!origin || origin === 'null') return true
  try {
    return new URL(origin).host === (req.headers['host'] ?? '')
  } catch {
    return false
  }
}

export const Config = Schema.object({
  listenHost: Schema.string()
    .description('监听地址。默认 127.0.0.1；要给其他机器连就填本机的具体网卡 IP，别用 0.0.0.0。')
    .default('127.0.0.1'),
  listenPort: Schema.natural()
    .description('监听端口。0 表示随机分配（启动日志里会打印实际端口）。')
    .default(7801),
  autoListen: Schema.boolean()
    .description('插件加载后是否自动监听。关掉就只能做出站连接。')
    .default(true),
  stateDir: Schema.string()
    .description('身份文件目录。留空则用 $DSH_HOME/dsh-peer。')
    .default(''),
  workspace: Schema.string()
    .description('peer 会话的工作目录（绝对路径）。留空则由连接的发起方决定：出站时跟随发起它的那个会话的目录，入站时用部署默认目录。')
    .default(''),
  label: Schema.string()
    .description('本机在对端界面里显示的名字。留空则用主机名。')
    .default(''),
  maxTurns: Schema.natural()
    .description('单条链路自动往返的轮次上限，防无限唤醒。人类在本会话里发言会重置。')
    .default(24),
  allowRemoteConnect: Schema.boolean()
    .description('是否允许 agent 通过 peer_connect 工具主动连出去。')
    .default(true),
})

export function apply(ctx, config) {
  const logger = ctx.logger ?? console
  const stateDir = resolveStateDir(config.stateDir)
  const identity = loadIdentity(stateDir)
  const localLabel = normalizeLabel(config.label, defaultLabel())

  // cwd 三级兜底：
  //   1. config.workspace（显式指定，绝对路径）
  //   2. 出站时发起它的那个会话的目录（人类在哪个工作区里发起，就在哪接）
  //   3. workingDirectory 服务的部署默认值
  // 用 process.cwd() 在这里是错的：Electron 主进程的 cwd 不一定是工作区。
  const workingRoot = isAbsolute(config.workspace) ? config.workspace : ctx.workingDirectory.defaultDirectory

  /** 所有活跃的寄生会话，key = linkId */
  const sessions = new Map()
  /** 出站拨号器 */
  const dialers = new Set()

  let listener
  let listenAddress = 'not started'

  /**
   * 别的机器能拿来拨的地址清单。
   * listenHost 是 127.0.0.1 时这里返回空 —— 那正是「对方连不上」最常见的原因，
   * 比在文档里写十遍管用。
   */
  function reachableUrls() {
    if (listener === undefined) return []
    const port = listenAddress.includes(':') ? listenAddress.slice(listenAddress.lastIndexOf(':') + 1) : ''
    if (port === '' || port === 'not started') return []
    if (LOOPBACK.has(config.listenHost)) return []
    const host = config.listenHost
    if (host === '0.0.0.0' || host === '::') {
      return lanAddresses().map(a => `ws://${a.address}:${port}`)
    }
    return [`ws://${host}:${port}`]
  }

  /**
   * @param link - 已握手的链路
   * @param cwdOverride - 出站时用发起会话的目录；入站时为 undefined，用部署默认
   */
  function attach(link, cwdOverride) {
    const existing = sessions.get(link.id)
    if (existing !== undefined) {
      // 同一个 linkId 又来一次 = 对端重连但没等我们挥手完。
      // 旧会话留着（历史有用），新链路接管。
      existing.markClosed('superseded by reconnect')
      sessions.delete(link.id)
    }
    const cwd = isAbsolute(cwdOverride) ? cwdOverride : workingRoot
    const session = new PeerSession({
      ctx,
      link,
      localLabel,
      peerLabel: link.peerLabel,
      cwd,
      maxTurns: config.maxTurns,
      logger,
    })
    sessions.set(link.id, session)

    link.onSay = text => {
      if (session.closed) return
      session.receive(text)
    }
    link.onClosed = reason => {
      session.markClosed(reason)
      // 一次性链路不留挂账，但要保证 run 结束前能读到它。
      setTimeout(() => {
        if (sessions.get(link.id) === session) sessions.delete(link.id)
      }, 0).unref?.()
    }

    session.start()
      .then(() => logger.info?.(`[peer] ${link.role} session ready: ${link.peerLabel} -> ${session.sessionId}`))
      .catch(error => {
        logger.error?.(`[peer] failed to start session for ${link.peerId}: ${error?.message ?? error}`)
        link.abort('session start failed')
        sessions.delete(link.id)
      })
    return session
  }

  const hub = {
    status() {
      return {
        localPeerId: identity.peerId,
        localLabel,
        listenHost: config.listenHost,
        listen: listenAddress,
        reachable: reachableUrls(),
        links: [...sessions.values()].map(s => s.describe()),
      }
    },
    async connect(url, token, label, cwd) {
      if (config.allowRemoteConnect !== true) {
        return { ok: false, reason: 'allowRemoteConnect is disabled' }
      }
      // 入口校验：模型给的 url/token 不可信。只允许 ws:// 或 wss://，且 token 非空。
      // 不做这一步时，非法 schema/地址会以模糊错误失败，或在轮询里白等 25 秒。
      const urlCheck = validatePeerUrl(url)
      if (!urlCheck.ok) return { ok: false, reason: urlCheck.reason }
      if (typeof token !== 'string' || token.trim() === '') {
        return { ok: false, reason: '令牌不能为空：要用对端 identity.json 里的 token' }
      }
      /** 这一次拨号派生出来的会话。onCreate 里写入，轮询时读。 */
      let attached
      const dialer = startDialer({
        url,
        token,
        localPeerId: identity.peerId,
        localLabel,
        onCreate: link => {
          if (label !== undefined && label.trim() !== '') link.peerLabel = normalizeLabel(label)
          attached = attach(link, cwd)
        },
        onLost: reason => logger.debug?.(`[peer] dial ${url} lost: ${reason}`),
      })
      dialers.add(dialer)

      // 轮询到握手完成或超时。startDialer 是 fire-and-forget，
      // 但工具调用需要一个确定的结果。
      const deadline = Date.now() + 25000
      while (Date.now() < deadline) {
        const status = dialer.status()
        if (status.connected && attached !== undefined) {
          return {
            ok: true,
            sessionId: attached.sessionId,
            peerLabel: attached.peerLabel,
          }
        }
        if (status.lastError !== '' && status.lastError !== 'connecting' && status.attempt >= 3) {
          dialer.stop()
          dialers.delete(dialer)
          return { ok: false, reason: status.lastError }
        }
        await new Promise(resolve => setTimeout(resolve, 200))
      }
      dialer.stop()
      dialers.delete(dialer)
      return { ok: false, reason: 'connect timeout' }
    },
  }

  registerTools(ctx, hub)

  // 浏览器面板的数据源。用一个只读 GET，面板每两秒拉一次。
  // 挂在 GUI 的 webServer 上而不是我们自己的 7801：界面与它同源，
  // 不需要额外开端口，也不会把拓扑暴露到网卡外面。
  // webServer 不是硬依赖（CLI profile 里可能没有），拿不到就静默跳过 ——
  // 面板会显示「无法读取」，但链路本身照常工作。
  //
  // 必须注册在 ctx.effect 里：register 返回的是 disposer，同一 (kind, path)
  // 重复注册会抛 "duplicate prefix route"。不交出去的话，热重载时旧 fiber
  // 的路由还挂在表上，新 fiber 走到这里直接抛错 —— apply 半途失败，后面的
  // listener 根本没起来，而 /peer/links 还在由那个已经 dispose 的旧闭包应答，
  // 表现成「面板有数据但 7801 没人听」。
  const webServer = ctx.get('webServer')


  if (webServer !== undefined) {
    // 面板端点是附属品：它起不来不该让链路也起不来。
    // 已经踩过一次 —— 旧 fiber 留下一条摘不掉的 /peer 路由，新 fiber 在这里抛
    // duplicate，apply 半途退出，7801 从此没人听，而 /peer/links 还由旧闭包
    // 用陈旧数据应答，看起来像「插件还活着」。所以这里必须自己吞掉异常。
    try {
      ctx.effect(() => webServer.register({
        kind: 'prefix',
        path: PANEL_ROUTE,
        handler(req, res) {
          if (!isSameOrigin(req)) {
            res.writeHead(403, { 'content-type': 'application/json', 'cache-control': 'no-store' })
            res.end(JSON.stringify({ error: 'cross-origin request rejected' }))
            return
          }
          if (!(req.url ?? '').startsWith(`${PANEL_ROUTE}/links`)) {
            res.writeHead(404, { 'content-type': 'application/json', 'cache-control': 'no-store' })
            res.end(JSON.stringify({ error: 'not found' }))
            return
          }
          if (req.method !== 'GET') {
            res.writeHead(405, { 'content-type': 'application/json', 'cache-control': 'no-store' })
            res.end(JSON.stringify({ error: 'GET required' }))
            return
          }
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify(hub.status()))
        },
      }))
    } catch (error) {
      logger.warn?.(`[peer] sidebar endpoint not available (${error?.message ?? error}). `
        + 'A restart of DSH clears stale routes; peer links themselves are unaffected.')
    }
  }

  if (config.autoListen) {
    listener = startListener({
      host: config.listenHost,
      port: config.listenPort,
      token: identity.token,
      localPeerId: identity.peerId,
      localLabel,
      onCreate: attach,
      onSay: undefined,
      onClosed: undefined,
    })
    listener.listen()
      .then(address => {
        const port = typeof address === 'object' && address !== null ? address.port : config.listenPort
        listenAddress = `${config.listenHost}:${port}`
        logger.info?.(`[peer] listening on ${listenAddress} as ${identity.peerId} (${localLabel})`)
        if (identity.fresh) {
          logger.info?.(`[peer] new identity written to ${join(stateDir, 'identity.json')} — copy its "token" to the other machine`)
        }
        // 「对端连不上」十次有九次是这个原因，值得每次都吵。
        if (LOOPBACK.has(config.listenHost)) {
          const candidates = lanAddresses()
          if (candidates.length > 0) {
            logger.warn?.(`[peer] listenHost is ${config.listenHost}, so only this machine can dial in. `
              + `To accept another machine, set listenHost to one of: ${candidates.map(a => `${a.address} (${a.iface})`).join(', ')}`)
          }
        }
      })
      .catch(error => {
        listenAddress = `failed: ${error?.message ?? error}`
        logger.error?.(`[peer] listen failed on ${config.listenHost}:${config.listenPort}: ${error?.message ?? error}`)
      })
  }

  ctx.effect(() => async () => {
    for (const dialer of dialers) dialer.stop()
    dialers.clear()
    await listener?.close()
    for (const session of sessions.values()) await session.dispose()
    sessions.clear()
  }, 'dsh-peer.lifecycle')

  logger.info?.(`[peer] v${PROTOCOL_VERSION} ready, identity ${identity.peerId} in ${stateDir}`)
}
