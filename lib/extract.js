// dsh-peer — 从会话事件里抽取「可以被转发的东西」
//
// 铁律：只转发 assistant 消息里的 text 块。
//   * reasoning 块 = 思维链，一律丢弃。
//   * stream 字段（AssistantStreamRecord[]）= 思维链的另一种形态，绝对不碰。
//   * tool-call / tool-addition / tool-removal 也不转发 —— 对端拿不到你的工具，
//     转发过去只会让它以为能调用。
//
// 会话历史里，同一轮（turn）会被切成多个 step，每个 step 一条 assistant/message。
// 所以我们按 turn 累积，只取该 turn 最后一条 assistant 消息的 text，
// 在 turn/end 时一次性转发。这样对端看到的是一整段话，不是碎片。

const DONE_MARKER = /<\s*peer\s*:\s*(done|wait|close)\s*\/?\s*>/i

const ALL_MARKERS = /<\s*peer\s*:\s*(done|wait|close)\s*\/?\s*>/gi

/** 从一条 assistant 消息里取纯文本。没有 text 块就返回空串。 */
export function textOfMessage(message) {
  const content = message?.content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n').trim()
}

/** 该文本里是否带了收敛标记，带了返回标记名（done/wait/close）。 */
export function readMarker(text) {
  const match = DONE_MARKER.exec(text ?? '')
  return match ? match[1].toLowerCase() : undefined
}

/** 去掉收敛标记本身，别让对端看见我们的控制信号。 */
export function stripMarkers(text) {
  return (text ?? '').replace(ALL_MARKERS, '').trim()
}

/** 给注入本端会话的对端文本加来源前缀。 */
export function decorate(peerLabel, text) {
  return `[peer:${peerLabel} · 对方 agent]\n${stripMarkers(text)}`
}

/** 判断一条 user/message 是不是人类自己说的（用来重置轮次预算）。 */
export function isHumanMessage(event) {
  if (event?.type !== 'user/message') return false
  const source = event.data?.source
  return !(source && typeof source === 'object' && source.kind === 'peer')
}
