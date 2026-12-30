// dsh-peer 离线自测：不连任何外部机器，只走 loopback + mock 宿主。
// 运行：node tests/offline.test.mjs
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import net from 'node:net'
import { WebSocket, WebSocketServer } from 'ws'

import { startListener } from '../lib/server.js'
import { startDialer, validatePeerUrl } from '../lib/client.js'
import { Link } from '../lib/link.js'
import { clampSay, decode, negotiate, normalizeLabel, PROTOCOL_PATH, LIMITS } from '../lib/protocol.js'
import { bearer, loadIdentity, tokenEquals } from '../lib/identity.js'
import { apply } from '../lib/index.js'

let checks = 0
async function ok(label, fn) {
  try { await fn() } catch (error) { console.error(`  FAIL ${label}`); throw error }
  checks += 1
  console.log(`  ok  ${label}`)
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function waitFor(predicate, label, ms = 4000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(25)
  }
  throw new Error(`timeout waiting for: ${label}`)
}

/* ------------------------------------------------------------- 协议层 */

await ok('协议：decode/negotiate/normalizeLabel/clampSay 边界', () => {
  assert.equal(decode('{"t":"say","text":"hi"}').text, 'hi')
  assert.equal(decode('not json'), undefined)
  assert.equal(decode('[]'), undefined)
  assert.equal(decode('{"t":""}'), undefined)
  assert.equal(negotiate([1, 2]), 1)
  assert.equal(negotiate([2]), undefined)
  assert.equal(negotiate('1'), undefined)
  assert.equal(normalizeLabel(' a\nb ', 'x'), 'a b')
  assert.equal(normalizeLabel(undefined, 'x'), 'x')
  assert.equal(normalizeLabel('z'.repeat(200), 'x').length, LIMITS.maxLabelChars)
  const long = 'y'.repeat(LIMITS.maxSayChars + 500)
  const clamped = clampSay(long)
  assert.ok(clamped.startsWith('y'.repeat(50)))
  assert.ok(clamped.includes('已截断，原文'))
  assert.ok(clamped.length < long.length)
  assert.equal(clampSay(123), '')
})

await ok('validatePeerUrl 只放行 ws:// 与 wss://，拒绝其他协议与凭据', () => {
  assert.equal(validatePeerUrl('ws://127.0.0.1:7801').ok, true)
  assert.equal(validatePeerUrl('wss://peer.example:7801/peer/v1').ok, true)
  for (const bad of ['', '   ', 'http://127.0.0.1:7801', 'https://x', 'file:///etc/passwd', 'ftp://x', 'ws://u:p@127.0.0.1:7801', 'not a url', 'javascript:alert(1)', undefined, 42]) {
    const result = validatePeerUrl(bad)
    assert.equal(result.ok, false, `should reject: ${String(bad)}`)
    assert.ok(typeof result.reason === 'string' && result.reason.length > 0)
  }
})

/* ------------------------------------------------------------- 身份层 */

await ok('identity：首次生成 token 并重建复用；tokenEquals 常量时间语义；bearer 解析', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-peer-id-'))
  try {
    const first = loadIdentity(dir)
    assert.equal(first.fresh, true)
    assert.ok(existsSync(join(dir, 'identity.json')))
    assert.ok(first.token.length >= 24)
    const second = loadIdentity(dir)
    assert.equal(second.fresh, false)
    assert.equal(second.token, first.token)
    assert.equal(second.peerId, first.peerId)
    assert.equal(tokenEquals(first.token, first.token), true)
    assert.equal(tokenEquals(first.token, second.token), true)
    assert.equal(tokenEquals(first.token, first.token + 'x'), false)
    assert.equal(tokenEquals('a', 'b'), false)
    assert.equal(tokenEquals(undefined, first.token), false)
    assert.equal(bearer({ authorization: `Bearer ${first.token}` }), first.token)
    assert.equal(bearer({ authorization: `bearer   ${first.token}  ` }), first.token)
    assert.equal(bearer({}), undefined)
    assert.equal(bearer({ authorization: 'Basic abc' }), undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/* --------------------------------------------------------- Link 帧语义 */

class FakeSocket extends EventEmitter {
  constructor() {
    super()
    this.readyState = 1
    this.sent = []
    this.closedCode = null
  }
  send(text) { this.sent.push(JSON.parse(text)) }
  close(code) { this.closedCode = code; this.readyState = 3; this.emit('close', code) }
  terminate() { this.readyState = 3 }
}

await ok('Link：超长 say 进入 onSay 前被 clampSay 截断（不把 256KiB 灌进会话）', () => {
  const ws = new FakeSocket()
  const got = []
  const link = new Link(ws, { role: 'listener', linkId: 'l1', peerId: 'p', peerLabel: 'P', localLabel: 'L', onSay: text => got.push(text), onClosed: () => {} })
  ws.emit('message', Buffer.from(JSON.stringify({ t: 'say', id: 'm1', text: 'z'.repeat(LIMITS.maxSayChars + 5000) })))
  assert.equal(got.length, 1)
  assert.ok(got[0].includes('已截断，原文'))
  assert.ok(got[0].length < LIMITS.maxSayChars + 100)
  // 半关后仍应收到对端 say（四次挥手语义）
  link.shutdown()
  ws.emit('message', Buffer.from(JSON.stringify({ t: 'say', id: 'm2', text: 'still heard' })))
  assert.deepEqual(got.slice(1), ['still heard'])
  link.abort('test done')
})

await ok('Link：连续坏帧计违规，达到 5 次断开；onClosed 只触发一次', () => {
  const ws = new FakeSocket()
  let closed = 0
  let reason = ''
  const violations = []
  new Link(ws, { role: 'listener', linkId: 'l2', peerId: 'p', peerLabel: 'P', localLabel: 'L', onClosed: r => { closed += 1; reason = r }, onViolation: r => violations.push(r) })
  for (let i = 0; i < 4; i += 1) ws.emit('message', Buffer.from('not json'))
  assert.equal(closed, 0)
  assert.equal(violations.length, 4)
  ws.emit('message', Buffer.from('still not json'))
  assert.equal(closed, 1)
  assert.match(reason, /protocol violation: malformed frame/)
  ws.emit('message', Buffer.from('not json'))
  assert.equal(closed, 1)
})

await ok('Link：ping→pong 回显；fin/finack/bye 完整挥手', () => {
  const ws = new FakeSocket()
  let closedReason = ''
  const link = new Link(ws, { role: 'dialer', linkId: 'l3', peerId: 'p', peerLabel: 'P', localLabel: 'L', onClosed: r => { closedReason = r } })
  ws.emit('message', Buffer.from(JSON.stringify({ t: 'ping', at: 123 })))
  assert.deepEqual(ws.sent.find(f => f.t === 'pong'), { t: 'pong', at: 123 })
  link.shutdown()
  assert.ok(ws.sent.some(f => f.t === 'fin'))
  ws.emit('message', Buffer.from(JSON.stringify({ t: 'fin', id: 'peer-fin' })))
  assert.ok(ws.sent.some(f => f.t === 'finack'))
  ws.emit('message', Buffer.from(JSON.stringify({ t: 'finack', id: 'l3' })))
  assert.equal(closedReason, 'handshake complete')
  assert.equal(ws.closedCode, 1000)
})

/* -------------------------------------------- 真实 loopback 握手/安全 */

await ok('listener↔dialer：welcome ack 回显 nonce，双向 say 与优雅关闭', async () => {
  const token = 'offline-token-0123456789'
  let listenerLink
  const heardByListener = []
  const listener = startListener({
    host: '127.0.0.1', port: 0, token, localPeerId: 'peer-l', localLabel: 'listener',
    onCreate: link => { listenerLink = link; link.onSay = text => heardByListener.push(text) },
  })
  const address = await listener.listen()
  assert.equal(address.address, '127.0.0.1')
  let dialerLink
  const heardByDialer = []
  const lost = []
  const dialer = startDialer({
    url: `ws://127.0.0.1:${address.port}`, token, localPeerId: 'peer-d', localLabel: 'dialer', retry: false,
    onCreate: link => { dialerLink = link; link.onSay = text => heardByDialer.push(text) },
    onLost: reason => lost.push(reason),
  })
  try {
    await waitFor(() => listenerLink !== undefined && dialerLink !== undefined, 'both links')
    dialerLink.send({ t: 'say', id: 'a', text: 'from dialer' })
    await waitFor(() => heardByListener.length === 1, 'listener say')
    assert.equal(heardByListener[0], 'from dialer')
    listenerLink.send({ t: 'say', id: 'b', text: 'from listener' })
    await waitFor(() => heardByDialer.length === 1, 'dialer say')
    assert.equal(heardByDialer[0], 'from listener')
    dialerLink.shutdown()
    await waitFor(() => lost.includes('handshake complete'), 'graceful close')
  } finally {
    dialer.stop()
    await listener.close()
  }
})

await ok('listener 拒绝无 nonce 的 hello（1002 bad hello nonce）', async () => {
  let gotLink = false
  const listener = startListener({ host: '127.0.0.1', port: 0, token: 'tok', localPeerId: 'pl', localLabel: 'l', onCreate: () => { gotLink = true } })
  const address = await listener.listen()
  try {
    const client = new WebSocket(`ws://127.0.0.1:${address.port}${PROTOCOL_PATH}`, { headers: { authorization: 'Bearer tok' } })
    const closed = new Promise(resolve => client.on('close', (code, reason) => resolve({ code, reason: reason.toString() })))
    await new Promise((resolve, reject) => { client.on('open', resolve); client.on('error', reject) })
    client.send(JSON.stringify({ t: 'hello', v: [1], peerId: 'raw', label: 'raw' }))
    const result = await closed
    assert.equal(result.code, 1002)
    assert.match(result.reason, /bad hello nonce/)
    assert.equal(gotLink, false)
  } finally {
    await listener.close()
  }
})

await ok('dialer 拒绝 ack 不匹配的 welcome（握手校验失败，不交付 Link）', async () => {
  const rogue = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise(resolve => rogue.once('listening', resolve))
  rogue.on('connection', socket => {
    socket.once('message', () => socket.send(JSON.stringify({ t: 'welcome', v: 1, peerId: 'rogue', label: 'rogue', linkId: 'r1', ack: 'wrong-nonce' })))
  })
  let created = false
  const lost = []
  const dialer = startDialer({
    url: `ws://127.0.0.1:${rogue.address().port}`, token: 'x', localPeerId: 'd', localLabel: 'd', retry: false,
    onCreate: () => { created = true }, onLost: reason => lost.push(reason),
  })
  try {
    await waitFor(() => lost.length > 0, 'ack mismatch reported')
    assert.equal(created, false)
    assert.match(lost[0], /握手校验失败/)
  } finally {
    dialer.stop()
    for (const client of rogue.clients) client.terminate()
    await new Promise(resolve => rogue.close(resolve))
  }
})

await ok('listener 遇到畸形 upgrade 请求行不崩，健康检查仍可用', async () => {
  const listener = startListener({ host: '127.0.0.1', port: 0, token: 'tok', localPeerId: 'pl', localLabel: 'l', onCreate: () => {} })
  const address = await listener.listen()
  const port = address.port
  try {
    await new Promise(resolve => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write('GET //[ HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n')
      })
      socket.on('error', () => resolve())
      socket.on('close', () => resolve())
      setTimeout(() => { socket.destroy(); resolve() }, 800)
    })
    await sleep(100)
    const res = await fetch(`http://127.0.0.1:${port}${PROTOCOL_PATH}/health`)
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { ok: true, v: 1 })
  } finally {
    await listener.close()
  }
})

/* --------------------------------------------------------- 宿主 mock */

function fakeRes() {
  return { status: null, headers: null, text: '', writeHead(status, headers) { this.status = status; this.headers = headers }, end(chunk) { if (chunk !== undefined) this.text += String(chunk) } }
}

await ok('apply（DSH 0.3/0.4 宿主契约）：路由与工具经 ctx.effect 托管、同源防护、connect 入口校验', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-peer-host-'))
  const routes = new Map()
  const tools = []
  const cleanups = []
  let identity
  const ctx = {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    workingDirectory: { defaultDirectory: dir, get: () => dir },
    tools: { register(tool) {
      tools.push(tool)
      return () => { const i = tools.indexOf(tool); if (i >= 0) tools.splice(i, 1) }
    } },
    webServer: {
      register(route) {
        const key = `${route.kind} ${route.path}`
        if (routes.has(key)) throw new Error(`${route.kind} route "${route.path}" is already registered`)
        routes.set(key, route)
        return () => { routes.delete(key) }
      },
    },
    get(name) { return name === 'webServer' ? this.webServer : undefined },
    effect(fn, label) {
      const dispose = fn()
      assert.equal(typeof dispose, 'function', `effect ${label} must return disposer`)
      cleanups.push(dispose)
      return () => dispose()
    },
  }
  try {
    apply(ctx, { listenHost: '127.0.0.1', listenPort: 0, autoListen: false, stateDir: join(dir, 'state'), workspace: dir, label: 'offline-host', maxTurns: 2, allowRemoteConnect: true })
    identity = loadIdentity(join(dir, 'state'))
    const route = routes.get('prefix /peer/panel')
    assert.ok(route, 'prefix /peer/panel 未注册')
    const call = async (method, url, headers = {}) => {
      const res = fakeRes()
      route.handler({ method, url, headers }, res)
      return res
    }

    const okRes = await call('GET', '/peer/panel/links', { host: '127.0.0.1:58985' })
    assert.equal(okRes.status, 200)
    assert.equal(okRes.headers['cache-control'], 'no-store')
    const body = JSON.parse(okRes.text)
    assert.equal(body.localPeerId, identity.peerId)
    assert.equal(body.listen, 'not started')
    assert.deepEqual(body.reachable, [])
    assert.deepEqual(body.links, [])
    assert.equal(okRes.text.includes(identity.token), false, '面板响应不得包含 token')

    const cross = await call('GET', '/peer/panel/links', { host: '127.0.0.1:58985', origin: 'http://evil.example' })
    assert.equal(cross.status, 403)
    const same = await call('GET', '/peer/panel/links', { host: '127.0.0.1:58985', origin: 'http://127.0.0.1:58985' })
    assert.equal(same.status, 200)
    assert.equal((await call('GET', '/peer/panel/other', { host: 'h' })).status, 404)
    assert.equal((await call('POST', '/peer/panel/links', { host: 'h' })).status, 405)

    assert.deepEqual(tools.map(t => t.name), ['peer_status', 'peer_connect'])
    const status = await tools[0].execute({}, {})
    assert.deepEqual(status, body)
    const [connectTool] = tools.filter(t => t.name === 'peer_connect')
    for (const bad of ['http://127.0.0.1:7801', 'file:///etc/passwd', '', 'ws://u:p@127.0.0.1:7801']) {
      const r = await connectTool.execute({ url: bad, token: 'tok' }, {})
      assert.equal(r.ok, false, `should reject ${bad}`)
      assert.ok(r.reason.length > 0)
    }
    const noToken = await connectTool.execute({ url: 'ws://127.0.0.1:7801', token: '   ' }, {})
    assert.equal(noToken.ok, false)
    assert.match(noToken.reason, /令牌/)

    // 生命周期：dispose 会摘掉路由
    for (const dispose of cleanups.splice(0)) await dispose()
    assert.equal(routes.size, 0, 'dispose 后 /peer/panel 路由仍残留')
    assert.equal(tools.length, 0, 'dispose 后 peer 工具仍残留（未交还 register disposer）')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

console.log(`\n${checks} offline checks passed`)
process.exit(0)
