/**
 * `/api/atomcode/*` 路由的访问检查。
 *
 * 判定分两层：
 *   1. **来源（peer）**：只放行本机进程、以及显式配置的 `allowedPeers`。
 *      本机进程不再写死 `127.0.0.1`：DSH 可以把 Web 服务绑在任意一个本机网卡地址上
 *      （例如只绑 WireGuard 的 `10.66.66.1`），此时同机请求的源地址就是那个地址。
 *      判据是 `remoteAddress === socket.localAddress`，即"你用本机自己的地址连了本机"。
 *   2. **权威（authority）**：`Host` 必须是本机回环或本机网卡地址，`Origin` 必须与
 *      `Host` 同源，跨站上下文（`Sec-Fetch-Site: cross-site`）直接拒绝。反向代理或
 *      域名部署可通过 `trustedHosts`（或自动继承 DSH 的 `--trusted-host`）显式放行。
 *
 * 为什么第二层不能省：
 *   - DNS rebinding：`attacker.example` 解析到本机地址后，浏览器同源读取路由响应；
 *     这种请求的 `Host` 是攻击者域名，不是本机地址。
 *   - 跨站调用：任意网页都能向本机地址发 `fetch`，浏览器会带上自己的 `Origin`。
 *
 * 为什么第一层还要保留：
 *   这些路由不走 DSH 自己的鉴权（`/api/remote.mux` 之外的普通 HTTP 路由由插件自己守），
 *   所以"谁可以来敲"必须由插件自己决定。默认只有本机；VPN / 反代部署需要显式加白名单。
 *
 * @module dsh-atomcode/access
 */

import { isIP } from 'node:net'

/** 会触发模型调用、可能消耗额度的调试接口：必须带本机 Origin 才放行。 */
export const REQUIRES_ORIGIN = new Set(['/api/atomcode/chat', '/api/atomcode/probe'])

// ---------------------------------------------------------------- 地址解析

/** IPv4 点分十进制 → 32 位整数；非法返回 undefined。 */
function ipv4ToInt(text) {
  const parts = text.split('.')
  if (parts.length !== 4) return undefined
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined
    const octet = Number(part)
    if (octet > 255) return undefined
    value = ((value << 8) | octet) >>> 0
  }
  return value
}

/** IPv6（含 `::` 简写与内嵌 IPv4）→ 16 字节 Buffer；非法返回 undefined。 */
function ipv6ToBytes(text) {
  let addr = text.trim().toLowerCase()
  const zoneAt = addr.indexOf('%')
  if (zoneAt !== -1) addr = addr.slice(0, zoneAt)

  // 内嵌 IPv4：::ffff:10.0.0.1 / ::10.0.0.1
  const embedded = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(addr)
  if (embedded) {
    const int = ipv4ToInt(embedded[1])
    if (int === undefined) return undefined
    addr = `${addr.slice(0, embedded.index)}${(int >>> 16).toString(16)}:${(int & 0xffff).toString(16)}`
  }

  const halves = addr.split('::')
  if (halves.length > 2) return undefined
  const head = halves[0] === '' ? [] : halves[0].split(':')
  const tail = halves.length === 2 && halves[1] !== '' ? halves[1].split(':') : []
  const missing = 8 - head.length - tail.length
  if (halves.length === 1 ? head.length !== 8 : missing < 0) return undefined
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...tail]

  const bytes = []
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return undefined
    const value = Number.parseInt(group, 16)
    bytes.push(value >> 8, value & 0xff)
  }
  return Buffer.from(bytes)
}

/**
 * 解析一个 IP 字面量，返回 `{ family, bytes }`；非法或非 IP 返回 undefined。
 * 方括号（`[::1]`）与 IPv4-mapped 前缀（`::ffff:127.0.0.1`）会被归一化掉。
 */
export function parseAddress(value) {
  let text = String(value ?? '').trim()
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1)
  if (text === '') return undefined
  text = text.replace(/^::ffff:(?=\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$)/i, '')
  const family = isIP(text)
  if (family === 4) {
    const int = ipv4ToInt(text)
    if (int === undefined) return undefined
    return { family, bytes: Buffer.from([int >>> 24, (int >>> 16) & 0xff, (int >>> 8) & 0xff, int & 0xff]) }
  }
  if (family === 6) {
    const bytes = ipv6ToBytes(text)
    return bytes === undefined ? undefined : { family, bytes }
  }
  return undefined
}

/** 两个地址是否相同（跨 v4-mapped 与 `::` 写法也比较为相同）。 */
export function sameAddress(left, right) {
  const a = parseAddress(left)
  const b = parseAddress(right)
  if (a === undefined || b === undefined) return false
  return a.family === b.family && a.bytes.equals(b.bytes)
}

/** 是否回环地址（127.0.0.0/8 与 ::1）。 */
export function isLoopbackAddress(value) {
  const parsed = parseAddress(value)
  if (parsed === undefined) return false
  if (parsed.family === 4) return parsed.bytes[0] === 127
  return parsed.bytes.equals(ipv6ToBytes('::1'))
}

/**
 * 地址是否命中白名单条目：单个 IP（`10.66.66.2`）或 CIDR（`10.66.66.0/24`）。
 * 支持 IPv4 与 IPv6；IPv4 与 IPv6 之间不做隐式映射匹配。
 */
export function addressMatchesEntry(address, entry) {
  const [base, prefixText] = String(entry ?? '').trim().split('/')
  const target = parseAddress(address)
  const network = parseAddress(base)
  if (target === undefined || network === undefined) return false
  if (prefixText === undefined) return target.family === network.family && target.bytes.equals(network.bytes)
  if (!/^\d{1,3}$/.test(prefixText)) return false
  const prefix = Number(prefixText)
  const width = network.family === 4 ? 32 : 128
  if (prefix > width || target.family !== network.family) return false
  const full = Math.floor(prefix / 8)
  if (full > 0 && !target.bytes.subarray(0, full).equals(network.bytes.subarray(0, full))) return false
  const remainder = prefix % 8
  if (remainder === 0) return true
  const mask = (0xff << (8 - remainder)) & 0xff
  return (target.bytes[full] & mask) === (network.bytes[full] & mask)
}

// ---------------------------------------------------------------- 主机名

/** 解析裸 authority（`host` 或 `host:port`）；非法返回 undefined。 */
function parseAuthority(authority, scheme = 'http:') {
  try {
    return new URL(`${scheme}//${authority}`)
  } catch {
    return undefined
  }
}

/**
 * 归一化后的 authority 字符串：`host`（未写端口）或 `host:port`（显式写了端口）。
 * 用 http 与 https 两种默认端口判断"是否显式写了端口"，避免把 `:80` / `:443` 误判成无端口。
 */
function canonicalAuthority(entry, entryUrl) {
  const otherScheme = entryUrl.protocol === 'http:' ? 'https:' : 'http:'
  const port = entryUrl.port !== '' ? entryUrl.port : new URL(`${otherScheme}//${entry}`).port
  return port === '' ? entryUrl.hostname : `${entryUrl.hostname}:${port}`
}

/**
 * `trustedHosts` 条目是否合法：必须是规范形式的裸 `host` 或 `host:port`，
 * 拒绝协议头、路径、userinfo、空白、悬空冒号、前导零端口、未加方括号的 IPv6 与通配符。
 */
export function isValidTrustedAuthority(entry) {
  if (typeof entry !== 'string') return false
  const entryUrl = parseAuthority(entry)
  if (entryUrl === undefined || entryUrl.hostname.includes('*')) return false
  return canonicalAuthority(entry, entryUrl) === entry.toLowerCase()
}

/** 解析请求 `Host` 头，确保是干净的裸 authority（无空白、userinfo、路径、查询或片段）。 */
function parseHostHeader(host, protocol = 'http:') {
  const raw = String(host ?? '')
  if (raw === '' || /\s/.test(raw)) return undefined
  const url = parseAuthority(raw, protocol)
  if (url === undefined) return undefined
  if (url.username !== '' || url.password !== '' || url.pathname !== '/' || url.search !== '' || url.hash !== '') {
    return undefined
  }
  return url
}

/**
 * `Host` 是否命中 `trustedHosts` 白名单：
 *   - 不带端口的条目（如 `dsh.example.com`）匹配该主机名的任意端口；
 *   - 带端口的条目（如 `dsh.example.com:8443`）只匹配该精确 authority。
 * 非法条目直接跳过，不抛错、也不放大授权范围。
 */
export function isTrustedAuthority(host, trustedHosts = [], protocol = 'http:') {
  const hostUrl = parseHostHeader(host, protocol)
  if (hostUrl === undefined) return false
  return trustedHosts.some(entry => {
    if (!isValidTrustedAuthority(entry)) return false
    const entryUrl = parseAuthority(entry, protocol)
    if (entryUrl === undefined) return false
    return canonicalAuthority(entry, entryUrl) === entryUrl.hostname
      ? entryUrl.hostname === hostUrl.hostname
      : entryUrl.host === hostUrl.host
  })
}

/** 取一个 Host / URL 字符串的 hostname（小写、去方括号）；非法返回 undefined。 */
export function hostnameOf(value) {
  const raw = String(value ?? '').trim()
  if (raw === '') return undefined
  try {
    return new URL(raw.includes('://') ? raw : `http://${raw}`).hostname.replace(/^\[|\]$/g, '').toLowerCase()
  } catch {
    return undefined
  }
}

/** 判定 Host / Origin 头是否指向本机回环（127.0.0.0/8 / localhost / ::1）。 */
export function isLoopbackHost(value) {
  const host = hostnameOf(value)
  if (host === undefined) return false
  if (host === 'localhost') return true
  return isLoopbackAddress(host)
}

/**
 * hostname 是否属于本机：回环，或等于本次连接的本地地址（DSH 绑定地址）。
 * `localAddress` 取 `req.socket.localAddress`。
 */
export function isLocalHostname(hostname, localAddress) {
  const host = String(hostname ?? '').replace(/^\[|\]$/g, '')
  if (host === '') return false
  if (host.toLowerCase() === 'localhost') return true
  if (isLoopbackAddress(host)) return true
  return localAddress !== undefined && sameAddress(host, localAddress)
}

/** Origin 是否与 Host 同源（端口按 Origin 的协议归一化，兼容 HTTPS 终止在反代上的情况）。 */
export function originMatchesHost(origin, host) {
  let source
  try {
    source = new URL(origin)
  } catch {
    return false
  }
  if (source.protocol !== 'http:' && source.protocol !== 'https:') return false
  const target = parseHostHeader(host, source.protocol)
  return target !== undefined && source.host === target.host
}

// ---------------------------------------------------------------- 放行判定

/**
 * 请求来源是否可信。
 *
 * 依次放行：回环地址 → 与本次连接本地地址相同的对端（同机经任意本机网卡访问）
 * → `allowedPeers` 白名单里的地址 / 网段。
 */
export function isTrustedPeer(remoteAddress, { localAddress, allowedPeers = [] } = {}) {
  if (isLoopbackAddress(remoteAddress)) return true
  if (localAddress !== undefined && sameAddress(remoteAddress, localAddress)) return true
  return allowedPeers.some(entry => addressMatchesEntry(remoteAddress, entry))
}

/**
 * 计算一条请求的访问拒绝原因；返回 `undefined` 表示放行。
 *
 * @param {{ headers?: Record<string, string | undefined> }} req
 * @param {{ requireOrigin?: boolean, localAddress?: string, trustedHosts?: string[], protocol?: 'http:' | 'https:' }} options
 *   `requireOrigin` 为 true 时缺少 Origin 也算拒绝；`localAddress` 是本次连接的本地地址。
 *   `trustedHosts` 为额外放行的裸 `host` / `host:port` 白名单；`protocol` 为监听器协议（缺省 `http:`）。
 * @returns {string | undefined}
 */
export function routeAccessError(req, { requireOrigin = false, localAddress, trustedHosts = [], protocol = 'http:' } = {}) {
  const headers = req.headers ?? {}
  const host = headers.host
  if (host === undefined || String(host).trim() === '') return '缺少 Host 头'
  const rawHost = String(host)
  const hostUrl = parseHostHeader(rawHost, protocol)
  if (hostUrl === undefined) return 'Host 头无法解析'
  const hostname = hostUrl.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (!isLocalHostname(hostname, localAddress) && !isTrustedAuthority(rawHost, trustedHosts, protocol)) {
    return 'Host 不是本机地址'
  }
  if (headers['sec-fetch-site'] === 'cross-site') return '请求来自跨站上下文'

  const origin = headers.origin
  if (origin === undefined) return requireOrigin ? '缺少本机 Origin 头' : undefined
  if (String(origin).trim() === 'null') return 'Origin 不是本机地址'
  return originMatchesHost(String(origin), rawHost) ? undefined : 'Origin 与 Host 不同源'
}
