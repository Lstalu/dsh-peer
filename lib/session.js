// dsh-peer — 寄生会话
//
// 一条链路 = 一个专用会话 = 一个 agent。
// 这是「模式 2」的落点：对端的 assistant 输出不是工具返回值，
// 而是以 user 消息注入本端会话 —— 于是在 GUI 里它是一个正常的对话气泡，
// 原文可见、和本端自己的话在同一条时间轴上。
//
// 三个必须做对的地方：
//   1. source 必须带自定义 kind（'peer'），否则本端模型会把对端当成人类用户。
//   2. 正文必须带来源前缀，理由同上，模型看不到 source 结构。
//   3. 系统提示必须明说「对面是另一个 agent 不是你用户」，否则它会开始猜用户偏好。

import { randomUUID } from 'node:crypto'
import { createUserMessage } from '@deepseek-ai/dsh-llm/message'
import { textOfMessage, readMarker, stripMarkers, decorate } from './extract.js'

const PROMPT_ORDER = 600
const MAX_TURNS_DEFAULT = 24

function buildPrompt({ localLabel, peerLabel, role, maxTurns }) {
  const who = role === 'listener'
    ? `另一台机器（${peerLabel}）主动连到了你这里`
    : `你主动连到了另一台机器（${peerLabel}）`
  return `# Peer 链路

${who}。这条会话是 **peer 专用会话**，对方不是人类用户，而是另一个 DSH 实例里的 agent。

## 你面对的是谁

- 对方是 agent，不是你的用户。不要推测「用户偏好」、不要用「您」。直接说事。
- 你产出的 assistant 文本会被**原样转发**给对方 agent。你说的话就是发给它的话。
- 你的思维链、工具调用、工具结果都**不会**转发。只有 assistant 的正文会被转发。

## 怎么收尾

每轮回答的最后，用一个标记告诉系统下一步怎么办：

- \`<peer:done>\` —— 这件事结束了，关闭链路。用户之后可以再开一条。
- \`<peer:wait>\` —— 你答完了，在等对方回应。链路保持。
- \`<peer:close>\` —— 立刻关闭，不要把我这轮的话发出去。

标记本身会被剥掉，对方看不到。**每轮必须写且只写一个**，否则按 \`<peer:wait>\` 处理。

## 边界

- 本轮往返上限 ${maxTurns} 轮，到顶会被强制收尾。人类在本会话里直接发言会重置计数。
- 不要在回答里编造对方的进度；你只能看到对方发给你的文本。
- 对方的原文以 \`[peer:${peerLabel} · 对方 agent]\` 开头，看到这个前缀就是在读对端的话。`
}

export class PeerSession {
  /**
   * @param options.ctx - 插件 ctx
   * @param options.link - 已握手的链路
   * @param options.localLabel / options.peerLabel
   * @param options.cwd - 工作目录（绝对路径）
   * @param options.maxTurns
   * @param options.logger
   */
  constructor(options) {
    this.ctx = options.ctx
    this.link = options.link
    this.localLabel = options.localLabel
    this.peerLabel = options.peerLabel
    this.cwd = options.cwd
    this.maxTurns = Number.isSafeInteger(options.maxTurns) && options.maxTurns > 0
      ? options.maxTurns
      : MAX_TURNS_DEFAULT
    this.logger = options.logger

    this.sessionId = `session-${randomUUID()}`
    this.title = `peer → ${options.peerLabel}`.slice(0, 80)
    this.handle = undefined
    this.turns = 0
    this.pending = []          // 本 turn 累积的 assistant 文本
    this.closed = false
    this.closing = false
    this.stopListening = undefined
  }

  get agent() {
    return this.handle?.agent
  }

  /**
   * 从全局默认模型配置里取一份 live 视图。放 getter 而不是快照，
   * 是为了让「设置页改了模型」对新连上的 peer 立即生效。
   * 拿不到 agentDefaultModel 就返回 undefined，让 agents.create 走它自己的默认。
   */
  #agentOptions() {
    const defaults = this.ctx.get('agentDefaultModel')
    if (defaults === undefined) return undefined
    return {
      get provider() { return defaults.currentSelection().provider },
      get model() { return defaults.currentSelection().model },
      get reasoningEffort() { return defaults.currentSelection().reasoningEffort },
    }
  }

  async start() {
    const sessionId = this.sessionId
    const promptText = buildPrompt({
      localLabel: this.localLabel,
      peerLabel: this.peerLabel,
      role: this.link.role,
      maxTurns: this.maxTurns,
    })

    // 模型选择必须显式给。agents.create 不会自动套用全局默认 ——
    // 官方在 dsh-api-session-controller/src/agent.ts:452-460 也是自己接的，
    // 而且用的是 live getter，这样设置页改了模型新会话立刻跟上。
    const agentOptions = this.#agentOptions()

    const handle = await this.ctx.agents.create({
      sessionId,
      meta: { cwd: this.cwd },
      ...(agentOptions === undefined ? {} : { agentOptions }),
      setup: agentCtx => {
        // setup 只注册，不驱动（官方注释：Setup composes, it never drives）。
        agentCtx.systemPrompt.section({
          name: 'peer:link',
          order: PROMPT_ORDER,
          text: promptText,
        })
      },
    })
    this.handle = handle

    // 给会话起个名字。不写的话标题生成器会跳过它 —— 它只认 source.kind==='user'
    // 的人类消息（dsh-session-title/src/index.ts:138），而这条会话里第一条 user
    // 消息是 'peer' 发来的，于是列表里永远显示「未命名」。
    // rename 会把标题 pin 成 source.kind='user'，正好阻止自动生成覆盖它。
    this.#rename()

    // agent-scoped 监听只收本会话事件，不需要再按 id 过滤。
    this.stopListening = this.agent.ctx.on('session/event', (session, event) => {
      this.#onEvent(session, event)
    })
    return this
  }

  /** 尽力而为：拿不到 sessionTitle 服务就跳过，不影响链路。 */
  #rename() {
    const arrow = this.link.role === 'listener' ? '←' : '→'
    this.title = `peer ${arrow} ${this.peerLabel}`.slice(0, 80)
    const titles = this.ctx.get('sessionTitle')
    if (titles === undefined) return
    try {
      titles.rename(this.agent.session, this.title)
    } catch (error) {
      this.logger?.debug?.(`peer session rename failed: ${error?.message ?? error}`)
    }
  }

  #onEvent(_session, event) {
    if (this.closed) return

    // 只有**人类**在本会话里直接发言才算接管、才重置预算。
    // 注意不能写成 "source.kind !== 'peer' 就重置" —— runtime-context 与
    // 各插件注入的 instructions 也都是 user/message，那样预算永远被清零。
    if (event.type === 'user/message') {
      if (event.data?.source?.kind === 'user') this.turns = 0
      return
    }

    if (event.type === 'assistant/message') {
      const text = textOfMessage(event.data?.message)
      if (text !== '') this.pending.push(text)
      return
    }

    if (event.type === 'turn/start') {
      this.pending = []
      return
    }

    if (event.type === 'turn/end') {
      this.#settle(event.data?.reason)
    }
  }

  #settle(reason) {
    const raw = this.pending.join('\n\n').trim()
    this.pending = []

    // 非正常收尾：把原因告诉对端，然后收工。不假装成功。
    const kind = reason?.kind
    if (kind !== undefined && kind !== 'completed') {
      const detail = kind === 'error'
        ? (reason.error?.message ?? 'unknown error')
        : (reason.reason?.kind ?? '')
      this.link.send({ t: 'say', id: randomUUID(), text: `[本机这一轮异常终止：${kind}${detail ? ` · ${detail}` : ''}]` })
      this.#finish()
      return
    }

    const marker = readMarker(raw)
    const body = stripMarkers(raw)

    if (marker === 'close') {
      this.#finish()
      return
    }
    if (marker === 'done') {
      if (body !== '') this.link.send({ t: 'say', id: randomUUID(), text: body })
      this.#finish()
      return
    }

    if (body !== '') this.link.send({ t: 'say', id: randomUUID(), text: body })

    // 预算到顶：不再等下一轮，直接收尾并告知对端。
    if (this.turns >= this.maxTurns) {
      this.link.send({
        t: 'say',
        id: randomUUID(),
        text: `[本机已达往返上限 ${this.maxTurns} 轮，链路收尾。需要继续请人类在界面里发言。]`,
      })
      this.#finish()
    }
  }

  /** 把对端的话注入本端会话，并唤醒 agent 跑一轮。 */
  receive(text) {
    if (this.closed || this.agent === undefined) return false
    this.turns += 1
    const message = createUserMessage({
      content: [{ type: 'text', text: decorate(this.peerLabel, text) }],
      source: { kind: 'peer', peerId: this.link.peerId, peerLabel: this.peerLabel },
    })
    this.agent.followup(message)
    return true
  }

  /** 走挥手关链，但不销毁会话（历史留着，人类还能翻）。 */
  #finish() {
    if (this.closing || this.closed) return
    this.closing = true
    this.link.shutdown()
  }

  /** 链路已断（无论谁关的）。只停监听，不 dispose —— 会话要留给人看。 */
  markClosed(reason) {
    if (this.closed) return
    this.closed = true
    this.stopListening?.()
    this.stopListening = undefined
    this.logger?.debug?.(`peer session ${this.sessionId} closed: ${reason}`)
  }

  /** 插件卸载时才真正销毁。 */
  async dispose() {
    this.closed = true
    this.stopListening?.()
    this.stopListening = undefined
    try {
      this.link.abort('plugin disposed')
    } catch {
      // 已经死了。
    }
    await this.handle?.dispose()
    this.handle = undefined
  }

  describe() {
    return {
      sessionId: this.sessionId,
      title: this.title,
      role: this.link.role,
      peerId: this.link.peerId,
      peerLabel: this.peerLabel,
      peerAddress: this.link.remoteAddress,
      peerPort: this.link.remotePort,
      localAddress: this.link.localAddress,
      localPort: this.link.localPort,
      connected: this.link.alive,
      openedAt: this.link.openedAt,
      turns: this.turns,
      maxTurns: this.maxTurns,
      lastError: this.link.lastError ?? '',
    }
  }
}
