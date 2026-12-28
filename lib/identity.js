// dsh-peer — 身份与令牌
//
// 每台机器 / 每个 DSH_HOME 一份：{ peerId, token, createdAt }。
// peerId 只是显示用的短名，真正的门禁是 token。
// 文件权限 0600，因为它等同于这条链路的密码。

import { mkdirSync, readFileSync, writeFileSync, chmodSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir, hostname, networkInterfaces } from 'node:os'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

const FILE_NAME = 'identity.json'

export function resolveStateDir(explicit) {
  if (typeof explicit === 'string' && explicit.trim() !== '') return explicit.trim()
  const home = process.env['DSH_HOME']
  if (typeof home === 'string' && home.trim() !== '') return join(home.trim(), 'dsh-peer')
  return join(homedir(), '.dsh', 'dsh-peer')
}

export function defaultLabel() {
  const raw = hostname().split('.')[0] || 'dsh'
  return raw.slice(0, 24)
}

/** 读或新建身份。返回 { peerId, token, path, fresh }。 */
export function loadIdentity(dir) {
  const path = join(dir, FILE_NAME)
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      if (typeof parsed?.peerId === 'string' && typeof parsed?.token === 'string'
        && parsed.peerId !== '' && parsed.token !== '') {
        return { peerId: parsed.peerId, token: parsed.token, path, fresh: false }
      }
    } catch {
      // 文件坏了就当没有，下面重建。旧文件会被覆盖。
    }
  }
  const identity = {
    peerId: `peer-${randomBytes(4).toString('hex')}`,
    token: randomBytes(24).toString('base64url'),
    createdAt: new Date().toISOString(),
  }
  mkdirSync(dir, { recursive: true })
  writeFileSync(path, `${JSON.stringify(identity, null, 2)}\n`, { mode: 0o600 })
  // Windows 上 writeFileSync 的 mode 不一定落到已有/新建文件上；POSIX 上再收紧一次。
  try {
    chmodSync(path, 0o600)
  } catch {
    // 不支持 POSIX mode 的文件系统（例如某些网络盘）上忽略。
  }
  return { peerId: identity.peerId, token: identity.token, path, fresh: true }
}

/**
 * 常量时间比较，避免按字节提前返回泄露前缀与长度。
 * 先各自 SHA-256 成等长摘要再 timingSafeEqual —— 长度不等时也不会提前返回。
 */
export function tokenEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const left = createHash('sha256').update(a, 'utf8').digest()
  const right = createHash('sha256').update(b, 'utf8').digest()
  return timingSafeEqual(left, right)
}

/** 从 Authorization: Bearer xxx 里取令牌；取不到返回 undefined。 */
export function bearer(headers) {
  const raw = headers?.['authorization']
  if (typeof raw !== 'string') return undefined
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim())
  return match?.[1]?.trim() || undefined
}

/**
 * 本机可被别的机器连到的 IPv4 地址。
 * 用途：装插件的人第一次配的时候不知道该把哪个 IP 给对方，
 * 而 listenHost 默认 127.0.0.1 的时候对方一定连不上 —— 把这条写进日志比写进文档有用。
 */
export function lanAddresses() {
  const out = []
  const all = networkInterfaces()
  for (const [name, list] of Object.entries(all)) {
    for (const entry of list ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue
      out.push({ iface: name, address: entry.address })
    }
  }
  return out
}
