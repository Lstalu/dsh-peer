// 传输层冒烟：只测 server ↔ client 的握手、说话、挥手。
// 不碰 DSH 运行时（agents/session），所以能独立跑。
//   node smoke.mjs

import { startListener } from './lib/server.js'
import { startDialer } from './lib/client.js'
import { PROTOCOL_VERSION } from './lib/protocol.js'

const TOKEN = 'smoke-token-please-replace'
const HOST = '127.0.0.1'
const PORT = 17801

const log = (...a) => console.log('[smoke]', ...a)
const fail = msg => { console.error('[smoke] FAIL:', msg); process.exit(1) }
const sleep = ms => new Promise(r => setTimeout(r, ms))

const listener = startListener({
  host: HOST,
  port: PORT,
  token: TOKEN,
  localPeerId: 'peer-listener',
  localLabel: 'smoke-listener',
  onCreate: link => {
    log('listener got link from', link.peerLabel, 'role=', link.role)
    link.onSay = text => {
      log('listener <- dialer:', JSON.stringify(text))
      link.send({ t: 'say', id: 'r1', text: '收到，我是 listener' })
    }
    link.onClosed = reason => log('listener link closed:', reason)
  },
})

const address = await listener.listen()
log('listener on', address.address, address.port)

let dialerGot = []
let dialerLink

const dialer = startDialer({
  url: `ws://${HOST}:${PORT}`,
  token: TOKEN,
  localPeerId: 'peer-dialer',
  localLabel: 'smoke-dialer',
  onCreate: link => {
    log('dialer linked to', link.peerLabel)
    dialerLink = link
    link.onSay = text => {
      dialerGot.push(text)
      log('dialer <- listener:', JSON.stringify(text))
    }
    link.onClosed = reason => log('dialer link closed:', reason)
  },
  onLost: reason => log('dialer lost:', reason),
})

// 1) 等握手
for (let i = 0; i < 50 && dialerLink === undefined; i += 1) await sleep(100)
if (dialerLink === undefined) fail('handshake did not complete')
log('handshake ok, version negotiation passed')

// 2) 说一句
dialerLink.send({ t: 'say', id: 'd1', text: '你好，我是 dialer' })
await sleep(300)
if (dialerGot.length !== 1) fail(`expected 1 reply, got ${dialerGot.length}`)
log('say round-trip ok')

// 3) 错误令牌必须被拒
await new Promise(resolve => {
  const bad = startDialer({
    url: `ws://${HOST}:${PORT}`,
    token: 'wrong-token',
    localPeerId: 'peer-bad',
    localLabel: 'bad',
    onCreate: () => { fail('wrong token was accepted') },
    onLost: () => {},
  })
  setTimeout(() => { bad.stop(); resolve() }, 1500)
})
log('wrong token rejected ok')

// 4) 挥手（半关）
dialerLink.shutdown()
await sleep(600)
log('graceful shutdown ok')

dialer.stop()
await listener.close()
log('all checks passed, v' + PROTOCOL_VERSION)
process.exit(0)
