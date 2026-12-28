// dsh-peer — 线协议（最小版）
//
// 设计取舍：
//   * 一帧 = 一个 WebSocket 文本帧 = 一个 JSON 对象，不走 NDJSON 行协议。
//     这样完全绕开「每帧必须补 \n，否则全卡在 StringDecoder 缓冲」那个坑。
//   * 未知 `t` 与未知字段双向忽略 —— 前向兼容，老端遇到新帧不炸。
//   * 版本是数组交集，不是相等。交集为空才算不兼容。
//
// 握手（两帧，不是三次）：
//   dialer  ─hello{v:[1], peerId, label, nonce}─▶  listener
//   dialer  ◀─welcome{v:1, peerId, label, nonce, ack}─  listener
//   第三次在 TCP 里是为了防「历史重复 SYN」，我们有 peerId + nonce + 版本交集，
//   这一层不存在那个问题，所以两帧足够。
//
// 挥手（四帧，半关）：
//   A ─fin{id}─▶ B          A 停止发新 say
//   A ◀─finack{id}─ B       B 确认收到，B 仍可发
//   B ─fin{id2}─▶ A         B 也关了
//   A ◀─finack{id2}─ B
//   A ─bye{id}─▶ B          然后 close()
//   之后 tombstone 保留 timeWaitMs，重连时若还带旧 linkId 的 say，直接丢。

export const PROTOCOL_VERSION = 1
export const PROTOCOL_PATH = '/peer/v1'

export const LIMITS = {
  /** 单帧上限（字符）。超过直接断开，不尝试解析。 */
  maxFrameBytes: 262144,
  /** 单条 say 的正文字符上限，超出截断并附标记。 */
  maxSayChars: 16000,
  /** 对端标签字符上限。 */
  maxLabelChars: 48,
  /** 心跳间隔。 */
  heartbeatMs: 25000,
  /** 多久收不到任何帧就判定死链。 */
  idleTimeoutMs: 90000,
  /** 等 finack / bye 的上限。 */
  finAckMs: 3000,
  /** 挥手完成后墓碑保留时长（TIME_WAIT）。 */
  timeWaitMs: 30000,
}

/** 所有合法帧类型。未知类型静默忽略。 */
export const FRAME_TYPES = new Set([
  'hello', 'welcome', 'say', 'fin', 'finack', 'bye', 'ping', 'pong', 'error',
])

export function encode(frame) {
  return JSON.stringify(frame)
}

/** 解析一帧；任何不合规都返回 undefined，由调用方决定是否计入违规。 */
export function decode(raw) {
  if (typeof raw !== 'string') return undefined
  if (raw.length === 0 || raw.length > LIMITS.maxFrameBytes) return undefined
  let value
  try {
    value = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  if (typeof value.t !== 'string' || value.t === '') return undefined
  return value
}

/** 把对端声明的版本数组与本地求交集，返回选中的版本或 undefined。 */
export function negotiate(theirs) {
  if (!Array.isArray(theirs)) return undefined
  const mine = new Set([PROTOCOL_VERSION])
  const shared = theirs
    .filter(v => Number.isSafeInteger(v) && mine.has(v))
    .sort((a, b) => b - a)
  return shared[0]
}

/** 规范化一个对端标签：去控制字符、裁剪长度、空则回落。 */
export function normalizeLabel(input, fallback = 'peer') {
  if (typeof input !== 'string') return fallback
  const cleaned = input.replace(/[\u0000-\u001f\u007f]/g, ' ').trim()
  if (cleaned === '') return fallback
  return cleaned.slice(0, LIMITS.maxLabelChars)
}

/** 截断过长的 say 正文。 */
export function clampSay(text) {
  if (typeof text !== 'string') return ''
  if (text.length <= LIMITS.maxSayChars) return text
  return `${text.slice(0, LIMITS.maxSayChars)}\n…（已截断，原文 ${text.length} 字符）`
}
