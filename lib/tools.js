// dsh-peer — 模型可见的工具
//
// 只暴露两个，都跟「看状态 / 主动连出去」有关。
// 故意不给「往对端发话」的工具 —— 那会退化成模式 1，
// 对端的话又变回工具返回值、又变成折叠卡片了。
// 会话本身才是发言通道。

import { defineTool } from '@deepseek-ai/dsh-tools'

const linkRow = {
  type: 'object',
  additionalProperties: false,
  properties: {
    sessionId: { type: 'string', required: true },
    role: { type: 'string', required: true },
    peerId: { type: 'string', required: true },
    peerLabel: { type: 'string', required: true },
    connected: { type: 'boolean', required: true },
    turns: { type: 'integer', required: true },
    maxTurns: { type: 'integer', required: true },
  },
}

export function registerTools(ctx, hub) {
  // DSH 0.4 的 register 返回 disposer；必须交还宿主 effect，热重载时才会撤销
  // 旧工具。旧版也支持 ctx.effect，因此这里可以统一走生命周期托管。
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'peer_status',
    description: 'List the peer links this DSH instance currently holds: peer id/label, role (listener/dialer), whether each side is still connected, and how many turns were exchanged in its parasitic session. Also reports the listen address and the LAN IPs available to hand to the other machine.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          localPeerId: { type: 'string', required: true },
          listen: { type: 'string', required: true },
          reachable: { type: 'array', required: true, items: { type: 'string' } },
          links: { type: 'array', required: true, items: linkRow },
        },
      },
      render: (_args, value) => {
        const head = [
          `Local peer id ${value.localPeerId}, listening on ${value.listen}.`,
          value.reachable.length === 0
            ? 'No LAN address detected — only this machine can reach the listener.'
            : `Other machines can dial: ${value.reachable.join('  ')}`,
          'The remote side must have dsh-peer installed and listening too; this is not a client/server pair.',
        ]
        if (value.links.length === 0) {
          head.push('No peer links right now.')
          return [{ type: 'text', text: head.join('\n') }]
        }
        head.push(`${value.links.length} peer link(s):`)
        head.push(value.links.map(l => `- ${l.peerLabel} [${l.peerId}] role=${l.role} connected=${l.connected} turns=${l.turns}/${l.maxTurns} session=${l.sessionId}`).join('\n'))
        return [{ type: 'text', text: head.join('\n') }]
      },
    },
    execute() {
      return Promise.resolve(hub.status())
    },
  })), 'dsh-peer.peer_status')

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'peer_connect',
    description: 'Dial another DSH instance that also has the dsh-peer plugin installed and listening, then let the two agents talk through a dedicated parasitic session. Both ends must run this plugin — there is no thin client. Returns the session id and the peer label once the handshake completes.',
    parameters: {
      url: {
        type: 'string',
        required: true,
        description: 'Base URL of the remote peer, e.g. ws://192.168.1.20:7801. The protocol path is appended automatically. Ask the other side to run peer_status to get the exact host:port.',
      },
      token: {
        type: 'string',
        required: true,
        description: 'Bearer token the REMOTE instance expects — the content of that machine\'s dsh-peer identity.json "token" field, not this machine\'s.',
      },
      label: {
        type: 'string',
        description: 'Optional human-readable label for the remote peer. Falls back to whatever the remote declares.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          reason: { type: 'string' },
          sessionId: { type: 'string' },
          peerLabel: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.ok
          ? `Peer link established with ${value.peerLabel}. Parasitic session ${value.sessionId}.`
          : `Peer link failed: ${value.reason ?? 'unknown'}.`,
      }],
    },
    async execute(args, exec) {
      // 新 peer 会话的工作目录跟随「发起这次拨号的那个会话」。
      // 人类在 G:\Downloads 里发起，peer 会话就落在 G:\Downloads，
      // 跟人类自己建的会话归到同一个桶里，工具也以那里为根执行。
      const cwd = exec.agent === undefined
        ? undefined
        : ctx.workingDirectory.get(exec.agent.session)
      return hub.connect(args.url, args.token, args.label, cwd)
    },
    timeoutMs: 30000,
  })), 'dsh-peer.peer_connect')

  return () => {}
}
