// Host-side phone remote service: an authenticated, mobile-first HTTP/WebSocket
// bridge into this process's sessionController. No request is forwarded through
// DSH's own browser origin; the phone app talks to this server directly.
import http from 'node:http'
import https from 'node:https'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import QRCode from 'qrcode'
import { WebSocketServer, WebSocket } from 'ws'
import { CloudflareTunnel } from './tunnel.js'
import { PushNotifier } from './push.js'
import {
  normalizeEvent,
  normalizeSelection,
  normalizeAssistantFrame,
  normalizeSessionStats,
  normalizeTokenUsage,
  normalizeContextPressure,
  normalizeContextBreakdown,
  summarizeAssistantStream,
} from './events.js'
import {
  COOKIE_NAME,
  newAccessKey,
  safeEqual,
  mintCookie,
  verifyCookie,
  parseCookies,
  cookieHeader,
  clearCookieHeader,
} from './auth.js'

const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url))
const PACKAGE_DIR = fileURLToPath(new URL('../', import.meta.url))
const VERSION = '0.4.9'

function defaultTlsDirectory() {
  return path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'phone-remote', 'tls')
}

function expandHome(value) {
  const text = String(value ?? '')
  if (text === '~') return os.homedir()
  if (text.startsWith('~/')) return path.join(os.homedir(), text.slice(2))
  return path.resolve(process.cwd(), text)
}

function generateSelfSignedCertificate(certFile, keyFile) {
  fs.mkdirSync(path.dirname(certFile), { recursive: true, mode: 0o700 })
  fs.mkdirSync(path.dirname(keyFile), { recursive: true, mode: 0o700 })
  const altNames = new Set(['DNS:localhost', 'IP:127.0.0.1', 'IP:0:0:0:0:0:0:0:1'])
  const hostName = os.hostname().replace(/[\r\n\u0000-\u001f]/g, '').trim()
  if (hostName) altNames.add(`DNS:${hostName}`)
  const interfaces = os.networkInterfaces()
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries || []) {
      if (!entry?.address || entry.address.includes('%')) continue
      if (entry.family === 'IPv4') altNames.add(`IP:${entry.address}`)
      else if (entry.family === 'IPv6' && !entry.address.toLowerCase().startsWith('fe80:')) altNames.add(`IP:${entry.address}`)
    }
  }
  // OpenSSL wants numbered DNS/alt entries in one subjectAltName section. Use
  // a single comma-separated value to avoid numbering two different types.
  const config = [
    '[req]',
    'distinguished_name = req_distinguished_name',
    'x509_extensions = v3_req',
    'prompt = no',
    '[req_distinguished_name]',
    'CN = DSH Phone Remote',
    'O = Local DSH Phone Remote',
    '[v3_req]',
    'basicConstraints = critical,CA:FALSE',
    'keyUsage = critical,digitalSignature,keyEncipherment',
    'extendedKeyUsage = serverAuth',
    `subjectAltName = ${[...altNames].join(',')}`,
    '',
  ].join('\n')
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-phone-tls-'))
  const configFile = path.join(tempDir, 'openssl.cnf')
  try {
    fs.writeFileSync(configFile, config, { mode: 0o600 })
    execFileSync(process.env.OPENSSL || 'openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '3650',
      '-keyout', keyFile, '-out', certFile, '-config', configFile,
    ], { stdio: 'ignore', timeout: 30_000 })
    fs.chmodSync(keyFile, 0o600)
    fs.chmodSync(certFile, 0o644)
  } catch (error) {
    throw new Error(`自动生成自签名 HTTPS 证书失败（需要 openssl）：${error?.message ?? error}`)
  } finally {
    try { fs.rmSync(tempDir, { recursive: true, force: true }) } catch {}
  }
}
const ACCESS_RECORD = 'phone-remote/access'
const MAX_BODY_BYTES = 48 * 1024 * 1024
const MAX_SNAPSHOT_RECORDS = 150
const STATE_POLL_MS = 4000
const WS_HEARTBEAT_MS = 15000

const DEFAULTS = {
  host: '::',
  port: 8787,
  pairPort: 8788,
  publicUrl: '',
  tunnel: 'off',
  autoStartTunnel: false,
  autoDownloadTunnel: false,
  cookieDays: 30,
  maxSessions: 200,
}

const CSP = [
  "default-src 'self'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self'",
  "connect-src 'self'",
  "manifest-src 'self'",
  "font-src 'self'",
  "frame-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ')

const FILE_LIMITS = 2 * 1024 * 1024
const FILE_TEXT_EXTENSIONS = new Set([
  'txt', 'text', 'log', 'md', 'markdown', 'mdx', 'rst', 'csv', 'tsv', 'json', 'jsonl', 'ndjson',
  'xml', 'urdf', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'properties', 'env',
  'html', 'htm', 'xhtml', 'css', 'scss', 'sass', 'less', 'styl',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx', 'vue', 'svelte',
  'py', 'pyi', 'rb', 'php', 'go', 'rs', 'java', 'kt', 'kts', 'swift', 'm', 'mm',
  'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'cs', 'fs', 'fsx', 'scala', 'clj', 'dart', 'lua', 'pl', 'r',
  'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'cmd', 'sql', 'graphql', 'gql', 'proto',
  'tex', 'bib', 'diff', 'patch', 'makefile', 'dockerfile', 'gitignore', 'editorconfig', 'lock',
])
const FILE_IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico', 'svg'])
const FILE_AUDIO_EXTENSIONS = new Set(['mp3', 'wav', 'm4a', 'aac', 'ogg', 'opus', 'flac'])
const FILE_VIDEO_EXTENSIONS = new Set(['mp4', 'm4v', 'webm', 'mov', 'ogv'])
const FILE_OFFICE_EXTENSIONS = new Set(['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx'])
const FILE_TEXT_NAMES = new Set(['dockerfile', 'makefile', 'readme', 'license', 'licence', 'changelog', 'authors', 'notice'])

const FILE_MIME_TYPES = new Map(Object.entries({
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.avif': 'image/avif', '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg', '.flac': 'audio/flac',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.ogv': 'video/ogg',
  '.zip': 'application/zip', '.gz': 'application/gzip', '.tar': 'application/x-tar', '.7z': 'application/x-7z-compressed',
  '.rar': 'application/vnd.rar', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.3gp': 'video/3gpp', '.mpeg': 'video/mpeg', '.mpg': 'video/mpeg',
}))


const STATIC_ROUTES = {
  '/': { file: 'app.html', type: 'text/html; charset=utf-8', cache: 'no-store' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8', cache: 'no-cache' },
  '/app.css': { file: 'app.css', type: 'text/css; charset=utf-8', cache: 'no-cache' },
  '/sw.js': { file: 'sw.js', type: 'text/javascript; charset=utf-8', cache: 'no-cache' },
  '/manifest.webmanifest': {
    file: 'manifest.webmanifest',
    type: 'application/manifest+json; charset=utf-8',
    cache: 'no-cache',
  },
  '/icon-180.png': { file: 'icon-180.png', type: 'image/png', cache: 'public, max-age=86400' },
  '/icon-192.png': { file: 'icon-192.png', type: 'image/png', cache: 'public, max-age=86400' },
  '/icon-512.png': { file: 'icon-512.png', type: 'image/png', cache: 'public, max-age=86400' },
}

const PAIR_ROUTES = {
  '/pair': { file: 'pair.html', type: 'text/html; charset=utf-8', cache: 'no-store' },
  '/pair.js': { file: 'pair.js', type: 'text/javascript; charset=utf-8', cache: 'no-cache' },
  '/pair.css': { file: 'pair.css', type: 'text/css; charset=utf-8', cache: 'no-cache' },
}

const LOCAL_ONLY_HEADERS = [
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'x-real-ip',
  'cf-connecting-ip',
  'cf-ray',
  'cf-visitor',
  'cdn-loop',
  'true-client-ip',
  'x-client-ip',
]

function normalizeIp(address) {
  let value = String(address ?? '')
  if (value.startsWith('::ffff:')) value = value.slice(7)
  if (value.includes('%')) value = value.split('%')[0]
  return value
}

function isLoopbackAddress(address) {
  const value = normalizeIp(address)
  return value === '::1' || value === 'localhost' || value.startsWith('127.')
}

function localInterfaceAddresses() {
  const addresses = new Set(['127.0.0.1', '::1'])
  try {
    for (const entries of Object.values(os.networkInterfaces())) {
      for (const entry of entries ?? []) {
        if (!entry.internal) addresses.add(normalizeIp(entry.address))
      }
    }
  } catch {}
  return addresses
}

function isLocalRequestAddress(address) {
  const value = normalizeIp(address)
  if (isLoopbackAddress(value)) return true
  return localInterfaceAddresses().has(value)
}

function localHostNames() {
  const names = new Set(['127.0.0.1', 'localhost', '::1'])
  for (const address of localInterfaceAddresses()) names.add(address.toLowerCase())
  try {
    names.add(os.hostname().toLowerCase())
    if (os.hostname().toLowerCase().endsWith('.local')) {
      names.add(os.hostname().toLowerCase().slice(0, -6))
    }
  } catch {}
  return names
}

function isLoopbackHost(host) {
  const value = String(host ?? '').replace(/^\[|\]$/g, '')
  return value === 'localhost' || value === '::1' || value.startsWith('127.')
}

function isWildcardHost(host) {
  const value = String(host ?? '').trim()
  return value === '' || value === '0.0.0.0' || value === '::' || value === '0:0:0:0:0:0:0:0'
}

function formatUrlHost(host) {
  const value = String(host)
  if (value.includes(':') && !value.startsWith('[')) return `[${value}]`
  return value
}

function isPublicIPv6(address) {
  const first = Number.parseInt(String(address ?? '').split(':')[0], 16)
  return Number.isFinite(first) && (first & 0xe000) === 0x2000
}

function isIPv6Address(address) {
  return String(address ?? '').includes(':')
}

function addressRank(entry) {
  const address = String(entry.address ?? '')
  if (entry.family === 'IPv6' || isIPv6Address(address)) return entry.public ? 0 : 3
  if (address.startsWith('192.168.')) return 1
  if (address.startsWith('10.')) return 2
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) return 2
  if (address.startsWith('100.')) return 3
  return 4
}

function pickLocalized(value) {
  if (typeof value === 'string') return value
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ''
  for (const key of ['zh-CN', 'zh-Hans', 'zh-Hans-CN', 'zh', 'en', 'en-US']) {
    if (typeof value[key] === 'string' && value[key].trim()) return value[key]
  }
  for (const candidate of Object.values(value)) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate
  }
  return ''
}

function fileExtension(name) {
  const value = String(name ?? '')
  const dot = value.lastIndexOf('.')
  if (dot < 0 || dot === value.length - 1) return ''
  return value.slice(dot + 1).toLowerCase()
}

function fileKind(extension, name) {
  const ext = String(extension ?? '').toLowerCase()
  if (FILE_IMAGE_EXTENSIONS.has(ext)) return 'image'
  if (ext === 'pdf') return 'pdf'
  if (FILE_OFFICE_EXTENSIONS.has(ext)) return 'office'
  if (ext === 'html' || ext === 'htm' || ext === 'xhtml') return 'html'
  if (ext === 'csv' || ext === 'tsv') return 'table'
  if (ext === 'md' || ext === 'markdown' || ext === 'mdx') return 'markdown'
  if (FILE_AUDIO_EXTENSIONS.has(ext)) return 'audio'
  if (FILE_VIDEO_EXTENSIONS.has(ext)) return 'video'
  if (FILE_TEXT_EXTENSIONS.has(ext)) return 'text'
  if (FILE_TEXT_NAMES.has(String(name ?? '').toLowerCase())) return 'text'
  return 'download'
}

function fileMime(extension, kind) {
  if (kind === 'text' || kind === 'markdown' || kind === 'table' || kind === 'html') return 'text/plain; charset=utf-8'
  return FILE_MIME_TYPES.get(`.${String(extension ?? '').toLowerCase()}`) ?? 'application/octet-stream'
}

function safeFilename(name) {
  return String(name || 'file').replace(/[\\/\r\n\0]/g, '_').slice(0, 240) || 'file'
}

function contentDisposition(type, filename) {
  const fallback = safeFilename(filename).replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  return `${type}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`
}

function expandHomePath(value) {
  const p = String(value ?? '')
  if (p === '~') return os.homedir()
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2))
  return p
}

function parseRangeHeader(value, size) {
  if (typeof value !== 'string' || !value.trim()) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim())
  if (!match) return undefined
  const [, startRaw, endRaw] = match
  if (startRaw === '' && endRaw === '') return undefined
  if (startRaw === '') {
    const suffix = Number(endRaw)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return undefined
    return { start: Math.max(0, size - suffix), end: size - 1, partial: true }
  }
  const start = Number(startRaw)
  if (!Number.isSafeInteger(start) || start < 0 || start >= size) return undefined
  let end = endRaw === '' ? size - 1 : Number(endRaw)
  if (!Number.isSafeInteger(end) || end < start) return undefined
  if (end >= size) end = size - 1
  return { start, end, partial: start !== 0 || end !== size - 1 }
}

function httpError(status, message, code = 'internal') {
  const error = new Error(message)
  error.status = status
  error.code = code
  return error
}

function remoteErrorStatus(error) {
  const code = typeof error?.code === 'string' ? error.code : ''
  if (code === 'session/not-found') return 404
  if (code === 'session/writer-held' || code === 'session/agent-busy' || code === 'session/conflict') return 409
  if (code === 'session/title-invalid') return 400
  if (code === 'session/migration-required') return 409
  if (code === 'session/model-unavailable' || code === 'session/provider-models-unavailable'
    || code === 'session/provider-credentials-unavailable') return 400
  if (code === 'gateway/cancelled') return 499
  if (code === 'gateway/input-invalid' || code === 'gateway/bad-request') return 400
  if (code === 'workspace-file/not-found') return 404
  if (code === 'workspace-file/not-regular-file' || code === 'workspace-file/not-directory') return 400
  if (code === 'workspace-file/too-large') return 413
  if (code === 'workspace-file/outside-workspace' || code === 'workspace-file/not-text') return 400
  if (code === 'workspace-file/search-failed') return 500
  if (code === 'document-render/failed') return 422
  if (code === 'FS_NOT_FOUND' || code === 'ENOENT') return 404
  if (code === 'FS_NOT_REGULAR_FILE' || code === 'FS_NOT_DIRECTORY' || code === 'EISDIR') return 400
  if (code === 'FS_TOO_LARGE') return 413
  return null
}

function errorMessage(error) {
  if (error instanceof Error) return error.message
  return String(error ?? '未知错误')
}

function sessionTitleOf(summary) {
  const title = summary?.projections?.values?.title
  return typeof title === 'string' ? title.trim() : ''
}

function clientAssetBuild() {
  let latest = 0
  for (const file of ['app.html', 'app.css', 'app.js']) {
    try { latest = Math.max(latest, fs.statSync(path.join(PUBLIC_DIR, file)).mtimeMs) } catch {}
  }
  return Math.round(latest).toString(36)
}

function compactQueueItem(item) {
  if (!item || typeof item !== 'object') return null
  const content = Array.isArray(item.content) ? item.content : []
  const text = content
    .filter(part => part && part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join('\n')
  const images = content.filter(part => part && part.type === 'image').length
  const files = content
    .filter(part => part && part.type === 'file' && part.attachment)
    .map(part => ({ name: String(part.attachment.name ?? '文件'), bytes: Number(part.attachment.bytes) || 0 }))
  const placement = item.placement === 'steering' || item.placement === 'context' ? item.placement : 'queued'
  return {
    id: String(item.id ?? ''),
    placement,
    text: text.length > 4000 ? `${text.slice(0, 3999)}…` : text,
    images,
    files,
    ...(typeof item.rpcId === 'string' ? { rpcId: item.rpcId } : {}),
  }
}

function compactQueue(queue) {
  if (!Array.isArray(queue)) return null
  return queue.map(compactQueueItem).filter(item => item && item.id).slice(0, 50)
}

function compactState(state) {
  const queue = compactQueue(state?.queue)
  return {
    running: Boolean(state?.running),
    active: Boolean(state?.active),
    queueCount: Array.isArray(state?.queue) ? state.queue.length : 0,
    queue,
    pendingInput: Array.isArray(state?.pendingInput) ? state.pendingInput.map(String) : [],
  }
}

function normalizePublicUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  try {
    const parsed = new URL(value.trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.origin
  } catch {
    return null
  }
}

function reasoningFragmentsForTranslation(text, maxTextChars) {
  const result = []
  const separator = /\r?\n(?:[\t ]*\r?\n)+/g
  let start = 0
  while (true) {
    const match = separator.exec(text)
    let remaining = text.slice(start, match?.index ?? text.length)
    while (remaining.length > maxTextChars) {
      let cut = maxTextChars
      if (/[\uD800-\uDBFF]/.test(remaining.charAt(cut - 1))) cut -= 1
      const whitespace = remaining.slice(0, cut).search(/\s+\S*$/)
      if (whitespace > 0) cut = whitespace
      const source = remaining.slice(0, cut)
      remaining = remaining.slice(cut)
      const suffix = remaining.match(/^\s+/)?.[0] ?? ''
      remaining = remaining.slice(suffix.length)
      result.push({ text: source, suffix })
    }
    result.push({ text: remaining, suffix: match?.[0] ?? '' })
    if (match === null) return result
    start = match.index + match[0].length
  }
}

class PhoneRemoteServer {
  constructor(ctx, config, log) {
    this.ctx = ctx
    this.config = { ...DEFAULTS, ...(config ?? {}) }
    this.log = log
    this.accessKey = null
    this.credentials = null
    this.server = null
    this.pairServer = null
    this.pairPort = null
    this.wss = null
    this.tunnel = null
    this.port = null
    this.protocol = null
    this.localUrl = null
    this.pairPageUrl = null
    this.closing = false
    this.activeWs = new Set()
    this.pendingQuestions = new Map()
    this.pendingApprovals = new Map()
    this.desktopRoutes = []
    this.pushNotifier = null
    this.lastPhoneSeen = 0
    this.failures = new Map()
    this.qrCache = new Map()
    this.runOutsideHmr = fn => fn()
    try {
      // Plugin Manager loads our plugin inside its HMR transaction. Node's
      // AsyncLocalStorage propagates that context into servers created here,
      // including every HTTP/WS callback. A phone prompt handled in that
      // context would start an agent turn inside the HMR transaction, making
      // any Plugin Manager call from that turn fail with "HMR transactions
      // cannot be nested". Exit that context for all remote requests.
      const hmr = this.ctx.get?.('hmr')
      const executing = hmr && typeof hmr === 'object' ? hmr.executing : undefined
      if (executing && typeof executing.exit === 'function') {
        this.runOutsideHmr = fn => executing.exit(fn)
      }
    } catch {}
  }

  _sc() {
    const sc = this.ctx.get('sessionController')
    if (!sc) throw httpError(503, '会话控制器尚未就绪', 'unavailable')
    return sc
  }

  async _loadOrCreateKey() {
    this.credentials = this.ctx.get('credentials') ?? null
    if (!this.credentials) {
      this.log('凭据服务不可用：配对密钥只保存在内存中，重启后需要重新配对')
      return newAccessKey()
    }
    try {
      const existing = await this.credentials.readRecord(ACCESS_RECORD)
      if (existing?.kind === 'api-key' && typeof existing.key === 'string' && existing.key.length >= 16) {
        return existing.key
      }
      const fresh = newAccessKey()
      await this.credentials.modifyRecord(ACCESS_RECORD, () => ({ kind: 'api-key', key: fresh }))
      this.log('已生成新的手机配对密钥（保存在 DSH 凭据中）')
      return fresh
    } catch (error) {
      this.log(`读取配对密钥失败，改用临时密钥：${errorMessage(error)}`)
      return newAccessKey()
    }
  }

  async rotateKey() {
    const fresh = newAccessKey()
    if (this.credentials) {
      await this.credentials.modifyRecord(ACCESS_RECORD, () => ({ kind: 'api-key', key: fresh }))
    }
    this.accessKey = fresh
    this.failures.clear()
    for (const ws of [...this.activeWs]) {
      try { ws.close(1008, 'pairing key rotated') } catch {}
    }
    this.activeWs.clear()
    try { this.pushNotifier?.clear() } catch {}
    this.log('配对密钥已轮换，所有已配对设备需要重新扫码')
    return fresh
  }

  async init() {
    const cfg = this.config
    if (!Number.isInteger(Number(cfg.port)) || Number(cfg.port) < 0 || Number(cfg.port) > 65535) {
      throw new Error(`无效端口：${String(cfg.port)}`)
    }
    const host = String(cfg.host ?? '').trim() || '0.0.0.0'
    this.config.host = host
    this.config.port = Number(cfg.port)
    this.config.tunnel = cfg.tunnel === 'off' ? 'off' : 'cloudflare'
    this.config.cookieDays = Math.max(1, Number(cfg.cookieDays) || 30)
    this.config.maxSessions = Math.max(1, Number(cfg.maxSessions) || 200)

    let tls
    const tlsConfig = cfg.tls && typeof cfg.tls === 'object' ? cfg.tls : null
    if (Boolean(tlsConfig?.certFile) !== Boolean(tlsConfig?.keyFile)) {
      throw new Error('tls 需要同时提供 certFile 和 keyFile')
    }
    const tlsDir = defaultTlsDirectory()
    const certFile = tlsConfig?.certFile ? expandHome(tlsConfig.certFile) : path.join(tlsDir, 'cert.pem')
    const keyFile = tlsConfig?.keyFile ? expandHome(tlsConfig.keyFile) : path.join(tlsDir, 'key.pem')
    if (!fs.existsSync(certFile) || !fs.existsSync(keyFile)) {
      if (tlsConfig?.certFile || tlsConfig?.keyFile) {
        throw new Error(`TLS 证书或私钥不存在：${certFile} / ${keyFile}`)
      }
      generateSelfSignedCertificate(certFile, keyFile)
    }
    let cert
    let key
    try {
      cert = fs.readFileSync(certFile)
    } catch (error) {
      throw new Error(`读取 TLS 证书失败（${certFile}）：${errorMessage(error)}`)
    }
    try {
      key = fs.readFileSync(keyFile)
    } catch (error) {
      throw new Error(`读取 TLS 私钥失败（${keyFile}）：${errorMessage(error)}`)
    }
    tls = { cert, key }

    this.accessKey = await this._loadOrCreateKey()
    if (this.closing) return
    this.pushNotifier = new PushNotifier({ dataDir: path.dirname(defaultTlsDirectory()), log: this.log })
    this.pushNotifier.init()

    const handler = (req, res) => {
      this.runOutsideHmr(() => this._handle(req, res)).catch(error => this._failRequest(res, error))
    }
    this.server = tls ? https.createServer(tls, handler) : http.createServer(handler)
    this.protocol = tls ? 'https:' : 'http:'

    await new Promise((resolve, reject) => {
      const server = this.server
      if (!server) { reject(new Error('服务器已关闭')); return }
      const onError = error => {
        server.removeListener('listening', onListening)
        reject(error)
      }
      const onListening = () => {
        server.removeListener('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(this.config.port, host)
    })
    if (this.closing) return
    const address = this.server.address()
    this.port = typeof address === 'object' && address ? address.port : this.config.port
    this.server.on('error', error => this.log(`HTTP 服务错误：${errorMessage(error)}`))
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 })
    this.server.on('upgrade', (req, socket, head) => {
      this.runOutsideHmr(() => this._handleUpgrade(req, socket, head))
    })
    this.localUrl = `${this.protocol}//127.0.0.1:${this.port}`

    if (!isWildcardHost(host) && !isLoopbackHost(host)) {
      this.pairPageUrl = `${this.protocol}//${formatUrlHost(host)}:${this.port}/pair`
    } else {
      this.pairPageUrl = `${this.localUrl}/pair`
    }
    if (tls) {
      try {
        await this._startPairServer(handler)
      } catch (error) {
        this.log(`本机 HTTP 配对页启动失败：${errorMessage(error)}；改用 ${this.pairPageUrl}`)
      }
    }
    const pairHint = this.pairPageUrl

    const targetHost = isWildcardHost(host) ? (host === '::' ? '::1' : '127.0.0.1') : host
    const tunnelTarget = `${this.protocol}//${formatUrlHost(targetHost)}:${this.port}`
    this.tunnel = new CloudflareTunnel({ target: tunnelTarget, config: this.config, log: this.log })
    this._registerDesktopRoutes()
    this.log(`手机遥控已启动，监听 ${host}:${this.port}`)
    this.log(`电脑上打开配对页：${pairHint}`)
    for (const item of this._lanInterfaces()) {
      this.log(`直连地址（${item.public ? 'IPv6 公网' : item.family}）：${this.protocol}//${formatUrlHost(item.address)}:${this.port}`)
    }
    if (this.config.autoStartTunnel && this.config.tunnel !== 'off') {
      this.tunnel.start().catch(() => {})
    }
  }

  async _startPairServer(handler) {
    const requested = Number(this.config.pairPort)
    if (!Number.isInteger(requested) || requested < 0 || requested > 65535) {
      throw new Error(`无效的 pairPort：${String(this.config.pairPort)}`)
    }
    const server = http.createServer(handler)
    try {
      await new Promise((resolve, reject) => {
        const onError = error => {
          server.removeListener('listening', onListening)
          reject(error)
        }
        const onListening = () => {
          server.removeListener('error', onError)
          resolve()
        }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen(requested, '127.0.0.1')
      })
    } catch (error) {
      try { server.close() } catch {}
      throw error
    }
    this.pairServer = server
    const address = server.address()
    this.pairPort = typeof address === 'object' && address ? address.port : requested
    server.on('error', error => this.log(`本机配对页错误：${errorMessage(error)}`))
    this.pairPageUrl = `http://127.0.0.1:${this.pairPort}/pair`
    this.log(`本机 HTTP 配对页（无需证书）：${this.pairPageUrl}`)
  }

  async _tokenLedgerInfo(res, url) {
    const tools = this.ctx.get('tools')
    if (!tools?.execute || !tools.get) throw httpError(503, '当前 DSH 未提供工具服务', 'tools-unavailable')
    let tool
    try { tool = tools.get('token_ledger_report') } catch (error) { throw this._wrapServiceError(error) }
    if (!tool) throw httpError(503, '未安装或未启用 Token 计费插件（dsh-token-ledger）', 'token-ledger-unavailable')

    const fmtDay = date => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
    const rawDays = url.searchParams.get('days') || '30'
    const days = rawDays === 'all' ? 0 : [7, 30, 90].includes(Number(rawDays)) ? Number(rawDays) : 30
    const tomorrow = new Date()
    const fromDate = days > 0 ? new Date(tomorrow.getFullYear(), tomorrow.getMonth(), tomorrow.getDate() - (days - 1)) : null
    const from = fromDate ? fmtDay(fromDate) : null
    const to = days > 0 ? fmtDay(tomorrow) : null
    const args = { action: 'summary', groupBy: 'model', limit: 20, ...(from ? { from, to } : {}) }
    let batch
    try {
      batch = await tools.execute({
        calls: [{
          type: 'tool-call',
          id: `phone-ledger-${randomUUID()}`,
          name: 'token_ledger_report',
          arguments: JSON.stringify(args),
        }],
        signal: AbortSignal.timeout(20000),
      })
    } catch (error) { throw this._wrapServiceError(error) }
    const first = batch && Array.isArray(batch.results) ? batch.results[0] : null
    const result = first?.result
    if (!result) throw httpError(502, 'Token 计费插件没有返回数据', 'token-ledger-empty')
    if (result.isError) {
      const text = Array.isArray(result.content) ? result.content.find(part => part?.type === 'text')?.text : ''
      throw httpError(502, String(text || 'Token 计费插件返回错误').slice(0, 500), 'token-ledger-error')
    }
    let value = result.value
    if (!value && Array.isArray(result.content)) {
      const text = result.content.find(part => part?.type === 'text')?.text
      if (text) { try { value = JSON.parse(text) } catch {} }
    }
    if (typeof value === 'string') { try { value = JSON.parse(value) } catch {} }
    if (!value || typeof value !== 'object' || value.ok === false) {
      throw httpError(502, String(value?.error || 'Token 计费插件没有返回有效数据').slice(0, 500), 'token-ledger-error')
    }
    const number = candidate => Number(candidate) || 0
    const totals = value.totals || {}
    const cost = totals.cost || {}
    const groups = (Array.isArray(value.groups) ? value.groups : Array.isArray(value.models) ? value.models : [])
      .slice(0, 20)
      .map(group => ({
        key: String(group.key ?? ''),
        label: String(group.label ?? group.key ?? ''),
        provider: String(group.provider ?? ''),
        model: String(group.model ?? ''),
        inputTokens: number(group.inputTokens),
        outputTokens: number(group.outputTokens),
        cacheReadTokens: number(group.cacheReadTokens),
        cacheWriteTokens: number(group.cacheWriteTokens),
        calls: number(group.calls),
        sessionCount: number(group.sessionCount),
        costTotal: number(group.costTotal),
      }))
    const sessions = (Array.isArray(value.sessions) ? value.sessions : [])
      .filter(session => session && session.inRange !== false)
      .slice(0, 12)
      .map(session => ({
        id: String(session.id ?? ''),
        title: String(session.title ?? ''),
        updatedAt: number(session.updatedAt),
        calls: number(session.totals?.calls),
        inputTokens: number(session.totals?.inputTokens),
        outputTokens: number(session.totals?.outputTokens),
        costTotal: number(session.totals?.cost?.total),
      }))
    const coverage = value.coverage || {}
    this._sendJson(res, 200, {
      ok: true,
      generatedAt: Date.now(),
      range: { days, from, to },
      currencySymbol: typeof value.currencySymbol === 'string' ? value.currencySymbol : '¥',
      totals: {
        inputTokens: number(totals.inputTokens),
        outputTokens: number(totals.outputTokens),
        cacheReadTokens: number(totals.cacheReadTokens),
        cacheWriteTokens: number(totals.cacheWriteTokens),
        reasoningTokens: number(totals.reasoningTokens),
        estimatedInputTokens: number(totals.estimatedInputTokens),
        estimatedCacheReadTokens: number(totals.estimatedCacheReadTokens),
        estimatedOutputTokens: number(totals.estimatedOutputTokens),
        calls: number(totals.calls),
        reportedCalls: number(totals.reportedCalls),
        cost: number(cost.total),
        inputCost: number(cost.input),
        outputCost: number(cost.output),
        cacheReadCost: number(cost.cacheRead),
        cacheWriteCost: number(cost.cacheWrite),
      },
      coverage: { folded: number(coverage.folded), total: number(coverage.total), missing: number(coverage.missing) },
      groups,
      sessions,
      estimateNote: typeof value.estimateNote === 'string' ? value.estimateNote : '',
    })
  }

  async _translationSnapshot(signal) {
    const cot = this.ctx.get('cotTranslation')
    if (!cot?.limits || !cot?.translate) return null
    const snapshot = await cot.limits(signal)
    if (!snapshot || typeof snapshot !== 'object') return null
    const preferences = snapshot.preferences && typeof snapshot.preferences === 'object' ? snapshot.preferences : {}
    const provider = typeof preferences.provider === 'string' ? preferences.provider : ''
    const targetLanguage = typeof preferences.targetLanguage === 'string' ? preferences.targetLanguage : 'auto'
    const maxTextChars = Math.max(200, Math.floor(Number(snapshot.maxTextChars) || 4000))
    const availableProviders = Array.isArray(snapshot.availableProviders) ? snapshot.availableProviders.map(String) : []
    if (!provider) return null
    return { cot, provider, targetLanguage, maxTextChars, availableProviders }
  }

  async _translationStatus(res) {
    try {
      const snapshot = await this._translationSnapshot(AbortSignal.timeout(15000))
      if (!snapshot) { this._sendJson(res, 200, { ok: true, available: false }); return }
      this._sendJson(res, 200, {
        ok: true,
        available: snapshot.availableProviders.includes(snapshot.provider),
        provider: snapshot.provider,
        targetLanguage: snapshot.targetLanguage,
        maxTextChars: snapshot.maxTextChars,
        availableProviders: snapshot.availableProviders,
      })
    } catch (error) {
      this._sendJson(res, 200, { ok: true, available: false, error: errorMessage(error) })
    }
  }

  async _translateReasoning(req, res) {
    const body = await this._readJson(req)
    const text = typeof body.text === 'string' ? body.text : ''
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
    if (!text.trim()) { this._sendJson(res, 200, { ok: true, translated: text, provider: '', targetLanguage: '' }); return }
    if (text.length > 60000) throw httpError(413, '思考内容过长，超出翻译范围', 'reasoning-too-long')
    if (!/^session-[A-Za-z0-9-]{8,}$/.test(sessionId)) throw httpError(400, '无效的会话 ID', 'session-id')
    let snapshot
    try { snapshot = await this._translationSnapshot(AbortSignal.timeout(15000)) }
    catch (error) { throw httpError(503, '翻译服务暂时不可用，请稍后重试', 'translation-unavailable') }
    if (!snapshot) throw httpError(503, '未启用 DSH 的思考过程翻译插件', 'translation-unavailable')
    if (!snapshot.availableProviders.includes(snapshot.provider)) {
      throw httpError(503, '当前翻译服务不可用，请在 DSH 的翻译设置里选择可用服务', 'translation-unavailable')
    }
    const requestedTarget = typeof body.targetLanguage === 'string' && /^(?:auto|[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{1,8})*)$/.test(body.targetLanguage.trim())
      ? body.targetLanguage.trim()
      : 'zh-CN'
    const targetLanguage = snapshot.targetLanguage !== 'auto' ? snapshot.targetLanguage : (requestedTarget === 'auto' ? 'zh-CN' : requestedTarget)
    let translated = ''
    try {
      for (const fragment of reasoningFragmentsForTranslation(text, snapshot.maxTextChars)) {
        if (!fragment.text.trim()) { translated += fragment.text + fragment.suffix; continue }
        const piece = await snapshot.cot.translate({
          text: fragment.text,
          targetLanguage,
          provider: snapshot.provider,
          sessionId,
        }, AbortSignal.timeout(30000))
        translated += (typeof piece === 'string' ? piece : fragment.text) + fragment.suffix
      }
    } catch (error) {
      this.log(`翻译思考过程失败：${errorMessage(error)}`)
      throw httpError(502, '翻译失败，请稍后重试', 'translation-failed')
    }
    this._sendJson(res, 200, { ok: true, translated, provider: snapshot.provider, targetLanguage })
  }

  async _pushSubscribe(req, res) {
    if (!this.pushNotifier?.ready) throw httpError(503, '当前 DSH 未启用浏览器推送', 'push-unavailable')
    const body = await this._readJson(req)
    let count
    try { count = this.pushNotifier.subscribe(body.subscription, { userAgent: String(req.headers['user-agent'] ?? '') }) }
    catch (error) { throw httpError(400, errorMessage(error), 'push-subscription') }
    this._sendJson(res, 200, { ok: true, subscriptions: count })
  }

  async _pushUnsubscribe(req, res) {
    const body = await this._readJson(req)
    const removed = this.pushNotifier?.unsubscribe(typeof body.endpoint === 'string' ? body.endpoint : '') || false
    this._sendJson(res, 200, { ok: true, removed })
  }

  async _pushTest(res) {
    if (!this.pushNotifier?.ready) throw httpError(503, '当前 DSH 未启用浏览器推送', 'push-unavailable')
    let result
    try { result = await this.pushNotifier.sendTest() } catch (error) { throw this._wrapServiceError(error) }
    this._sendJson(res, 200, { ok: true, ...result })
  }

  _subagentSettingsState() {
    const settings = this.ctx.get('settings')
    if (!settings?.describe) throw httpError(503, '当前 DSH 未提供设置服务', 'settings-unavailable')
    let descriptors
    try { descriptors = settings.describe({ redactSecrets: true }) } catch (error) { throw this._wrapServiceError(error) }
    const list = Array.isArray(descriptors) ? descriptors : []
    const byName = new Map(list.map(item => [String(item?.ns ?? ''), item]))
    const limits = byName.get('subagent') ?? null
    const models = byName.get('subagent-model-selection-settings')
      ?? byName.get('subagent-model-selection')
      ?? null
    return { settings, limits, models }
  }

  async _subagentSettings(res) {
    const { limits, models } = this._subagentSettingsState()
    this._sendJson(res, 200, {
      limits: limits
        ? { values: limits.value ?? {}, revision: limits.revision, ns: String(limits.ns) }
        : null,
      models: models
        ? { values: models.value ?? {}, revision: models.revision, ns: String(models.ns) }
        : null,
    })
  }

  async _saveSubagentSettings(req, res) {
    const body = await this._readJson(req)
    const { settings, limits, models } = this._subagentSettingsState()
    const saved = { limits: false, models: false }
    if (body.limits) {
      if (!limits) throw httpError(503, '当前 DSH 未提供子智能体限制设置', 'subagent-limits-unavailable')
      const maxDepth = Number(body.limits.maxDepth)
      const maxActiveSubagents = Number(body.limits.maxActiveSubagents)
      if (!Number.isSafeInteger(maxDepth) || maxDepth < 0
        || !Number.isSafeInteger(maxActiveSubagents) || maxActiveSubagents < 1) {
        throw httpError(400, '子智能体限制必须是非负整数，并行数至少为 1', 'subagent-limits')
      }
      try {
        await settings.update(String(limits.ns), { maxDepth, maxActiveSubagents }, body.limits.revision)
      } catch (error) { throw this._wrapServiceError(error) }
      saved.limits = true
    }
    if (body.models) {
      if (!models) throw httpError(503, '当前 DSH 未提供子智能体模型设置', 'subagent-models-unavailable')
      const enabled = Boolean(body.models.enabled)
      const allowedModels = Array.isArray(body.models.allowedModels)
        ? body.models.allowedModels
          .filter(item => item && typeof item.provider === 'string' && typeof item.model === 'string')
          .map(item => ({ provider: item.provider, model: item.model }))
        : []
      if (enabled && allowedModels.length === 0) {
        throw httpError(400, '启用子智能体自选模型前，至少选择一个允许的模型', 'subagent-models-empty')
      }
      const defaultModel = body.models.defaultModel
        && typeof body.models.defaultModel.provider === 'string'
        && body.models.defaultModel.provider.trim()
        && typeof body.models.defaultModel.model === 'string'
        && body.models.defaultModel.model.trim()
        ? { provider: body.models.defaultModel.provider.trim(), model: body.models.defaultModel.model.trim() }
        : null
      const ops = [
        { op: 'set', path: ['enabled'], value: enabled },
        { op: 'set', path: ['allowedModels'], value: allowedModels },
        defaultModel
          ? { op: 'set', path: ['defaultModel'], value: defaultModel }
          : { op: 'unset', path: ['defaultModel'] },
      ]
      try {
        await settings.mutate(String(models.ns), ops, body.models.revision)
      } catch (error) { throw this._wrapServiceError(error) }
      saved.models = true
    }
    if (!saved.limits && !saved.models) throw httpError(400, '没有保存任何子智能体设置', 'empty-settings')
    await this._subagentSettings(res)
  }

  async _pluginInfo(res) {
    const manager = this.ctx.get('pluginManager')
    if (!manager?.listBundles || !manager?.listPlugins) {
      throw httpError(503, '当前 profile 不支持插件列表', 'plugins-unavailable')
    }
    let rawBundles
    let rawPlugins
    try {
      ;[rawBundles, rawPlugins] = await Promise.all([
        manager.listBundles(),
        manager.listPlugins(),
      ])
    } catch (error) {
      throw this._wrapServiceError(error)
    }
    const plugins = (Array.isArray(rawPlugins) ? rawPlugins : [])
      .filter(plugin => plugin && typeof plugin.entryId === 'string')
      .map(plugin => ({
        entryId: String(plugin.entryId),
        moduleName: String(plugin.moduleName ?? ''),
        enabled: Boolean(plugin.enabled),
        phase: plugin.fiberPhase == null ? null : String(plugin.fiberPhase),
        ...(plugin.diagnostic ? { diagnostic: String(plugin.diagnostic).slice(0, 2000) } : {}),
        ...(plugin.readOnlyReason ? { readOnlyReason: String(plugin.readOnlyReason) } : {}),
      }))
    const entryById = new Map(plugins.map(plugin => [plugin.entryId, plugin]))
    const bundles = (Array.isArray(rawBundles) ? rawBundles : [])
      .filter(bundle => bundle && typeof bundle.name === 'string')
      .map(bundle => {
        const rows = (Array.isArray(bundle.rows) ? bundle.rows : [])
          .filter(row => row && typeof row.moduleName === 'string')
          .map(row => {
            const entry = row.entryId == null ? null : entryById.get(String(row.entryId)) ?? null
            return {
              id: String(row.rowId ?? row.moduleName),
              moduleName: String(row.moduleName),
              title: pickLocalized(row.meta?.title) || String(row.moduleName),
              description: pickLocalized(row.meta?.description),
              enabled: entry ? entry.enabled : null,
              phase: entry ? entry.phase : null,
              ...(entry?.diagnostic ? { diagnostic: entry.diagnostic } : {}),
            }
          })
        return {
          name: String(bundle.name),
          title: pickLocalized(bundle.meta?.title) || String(bundle.name),
          description: pickLocalized(bundle.meta?.description) || String(bundle.description ?? ''),
          version: typeof bundle.version === 'string' ? bundle.version : '',
          official: Boolean(bundle.official),
          installed: Boolean(bundle.installed),
          enabled: Boolean(bundle.enabled),
          optional: Boolean(bundle.optional),
          removable: Boolean(bundle.removable),
          availability: String(bundle.availability ?? ''),
          rows,
          ...(bundle.error
            ? {
              error: {
                code: String(bundle.error.code ?? 'error'),
                ...(bundle.error.diagnostic ? { message: String(bundle.error.diagnostic).slice(0, 2000) } : {}),
              },
            }
            : {}),
        }
      })
      .sort((left, right) => (
        Number(right.enabled) - Number(left.enabled)
        || Number(right.installed) - Number(left.installed)
        || Number(right.official) - Number(left.official)
        || left.title.localeCompare(right.title)
      ))
    this._sendJson(res, 200, {
      bundles,
      plugins,
      summary: {
        total: bundles.length,
        enabled: bundles.filter(bundle => bundle.enabled).length,
        installed: bundles.filter(bundle => bundle.installed).length,
        runtime: plugins.length,
      },
    })
  }

  _publicQuestion(record) {
    return {
      id: record.id,
      sessionId: record.sessionId,
      callId: record.callId,
      questions: record.questions.map(question => ({
        id: String(question.id ?? ''),
        ...(typeof question.header === 'string' && question.header ? { header: question.header } : {}),
        question: String(question.question ?? ''),
        ...(typeof question.detail === 'string' && question.detail ? { detail: question.detail } : {}),
        multiSelect: Boolean(question.multiSelect),
        options: Array.isArray(question.options)
          ? question.options
            .filter(option => option && typeof option.label === 'string')
            .map(option => ({
              label: option.label,
              ...(typeof option.description === 'string' && option.description ? { description: option.description } : {}),
            }))
          : [],
        ...(question.intent && typeof question.intent === 'object'
          ? { intent: { kind: String(question.intent.kind ?? '') } }
          : {}),
      })),
    }
  }

  _publicQuestions() {
    return [...this.pendingQuestions.values()].map(record => this._publicQuestion(record))
  }

  _publicApproval(record) {
    return {
      id: record.id,
      sessionId: record.sessionId,
      callId: record.callId,
      toolName: record.toolName,
      ...(record.reason ? { reason: record.reason } : {}),
      ...(record.displayReason ? { displayReason: record.displayReason } : {}),
    }
  }

  _publicApprovals() {
    return [...this.pendingApprovals.values()].map(record => this._publicApproval(record))
  }

  _phoneCanAnswer() {
    return this.activeWs.size > 0 || (Date.now() - this.lastPhoneSeen < 5 * 60 * 1000)
  }

  _phoneVisible() {
    for (const ws of this.activeWs) {
      if (ws.phoneVisible === true) return true
    }
    return false
  }

  _notifyPhone(payload) {
    if (!this.pushNotifier?.ready || this._phoneVisible()) return
    void this.pushNotifier.send(payload).catch(error => this.log(`推送通知失败：${errorMessage(error)}`))
  }

  _finishApproval(record) {
    if (record.finished) return
    record.finished = true
    if (record.signal && record.onAbort) {
      try { record.signal.removeEventListener('abort', record.onAbort) } catch {}
    }
    if (this.pendingApprovals.get(record.id) === record) {
      this.pendingApprovals.delete(record.id)
      this._broadcastQuestionMessage({
        t: 'approval-resolved',
        id: record.id,
        sessionId: record.sessionId,
      })
    }
  }

  async handleApprovalRequest(request, next) {
    const sessionId = request?.agent?.id == null ? '' : String(request.agent.id)
    if (!sessionId || !this._phoneCanAnswer()) return next()
    if (request.signal?.aborted) return 'cancelled'
    const callId = request.callId == null ? '' : String(request.callId)
    const id = `${sessionId}:approval:${callId || randomUUID()}`
    let resolveDecision
    const decisionPromise = new Promise(resolve => { resolveDecision = resolve })
    const record = {
      id,
      sessionId,
      callId,
      toolName: String(request.toolName ?? ''),
      reason: typeof request.reason === 'string' ? request.reason : '',
      displayReason: pickLocalized(request.displayReason),
      signal: request.signal,
      resolve: resolveDecision,
      finished: false,
    }
    record.onAbort = () => {
      if (record.finished) return
      this._finishApproval(record)
      record.resolve('cancelled')
    }
    this.pendingApprovals.set(id, record)
    if (request.signal) request.signal.addEventListener('abort', record.onAbort, { once: true })
    this._broadcastQuestionMessage({ t: 'approval-request', approval: this._publicApproval(record) })
    const approvalDetail = record.displayReason || record.reason || ''
    this._notifyPhone({
      title: 'DSH 需要你的权限审批',
      body: `${record.toolName || '工具'}${approvalDetail ? ` · ${approvalDetail}` : ''}`.replace(/\s+/g, ' ').slice(0, 180),
      tag: `approval:${id}`,
      url: `/#chat=${encodeURIComponent(sessionId)}`,
      icon: '/icon-192.png',
    })
    try {
      return await decisionPromise
    } finally {
      this._finishApproval(record)
    }
  }

  async _answerApproval(req, res, sessionId) {
    const body = await this._readJson(req)
    const id = typeof body.approvalId === 'string' ? body.approvalId : ''
    const decision = body.decision === 'allowed-once' ? 'allowed-once' : body.decision === 'rejected' ? 'rejected' : ''
    if (!decision) throw httpError(400, '不支持的审批结果', 'approval-decision')
    const record = this.pendingApprovals.get(id)
    if (!record || record.sessionId !== sessionId || record.finished) {
      throw httpError(404, '这个审批已结束或不存在', 'approval-not-found')
    }
    this._finishApproval(record)
    record.resolve(decision)
    this._sendJson(res, 200, { ok: true, outcome: decision })
  }

  _broadcastQuestionMessage(payload) {
    const text = JSON.stringify(payload)
    for (const ws of [...this.activeWs]) {
      if (ws.readyState !== WebSocket.OPEN) continue
      try { ws.send(text) } catch {}
    }
  }

  _finishQuestion(record, note = true) {
    if (record.finished) return
    record.finished = true
    if (record.signal && record.onAbort) {
      try { record.signal.removeEventListener('abort', record.onAbort) } catch {}
    }
    if (this.pendingQuestions.get(record.id) === record) {
      this.pendingQuestions.delete(record.id)
      if (note) {
        this._broadcastQuestionMessage({
          t: 'question-resolved',
          id: record.id,
          sessionId: record.sessionId,
        })
      }
    }
  }

  /**
   * Prepend a Host waterfall listener so a question asked by ask_user_question
   * can be answered on the phone. The built-in Web UI answerer remains in the
   * chain through next(); the first answer wins.
   */
  async handleUserQuestion(request, next) {
    const sessionId = request?.agent?.id == null ? '' : String(request.agent.id)
    const questions = Array.isArray(request?.questions) ? request.questions : []
    const phoneAvailable = this.activeWs.size > 0 || (Date.now() - this.lastPhoneSeen < 5 * 60 * 1000)
    if (!sessionId || questions.length === 0 || !phoneAvailable) return next()

    const callId = request?.wait?.callId == null ? '' : String(request.wait.callId)
    const id = `${sessionId}:${callId || randomUUID()}`
    let resolveQuestion
    let rejectQuestion
    const answerPromise = new Promise((resolve, reject) => {
      resolveQuestion = resolve
      rejectQuestion = reject
    })
    const record = {
      id,
      sessionId,
      callId,
      questions,
      request,
      signal: request.signal,
      resolve: resolveQuestion,
      reject: rejectQuestion,
      finished: false,
    }
    record.onAbort = () => {
      if (record.finished) return
      this._finishQuestion(record)
      record.reject(Object.assign(new Error('提问已取消'), { code: 'ASK_ABORTED' }))
    }
    this.pendingQuestions.set(id, record)
    if (request.signal?.aborted) record.onAbort()
    else if (request.signal) request.signal.addEventListener('abort', record.onAbort, { once: true })

    this._broadcastQuestionMessage({ t: 'question-request', question: this._publicQuestion(record) })
    const firstQuestion = questions[0]?.question ? String(questions[0].question).replace(/\s+/g, ' ').trim() : ''
    this._notifyPhone({
      title: 'DSH 有问题等你回答',
      body: firstQuestion.slice(0, 180) || '点开查看问题',
      tag: `question:${id}`,
      url: `/#chat=${encodeURIComponent(sessionId)}`,
      icon: '/icon-192.png',
    })

    try {
      // Handle this one through the phone only. Calling the built-in Web UI's
      // next() in parallel leaves its pending question card open after the
      // phone wins the race, which keeps DSH's pendingInput stuck on "question".
      return await answerPromise
    } finally {
      this._finishQuestion(record)
    }
  }

  async _answerQuestion(req, res, sessionId) {
    const body = await this._readJson(req)
    const id = typeof body.questionId === 'string' ? body.questionId : ''
    const record = this.pendingQuestions.get(id)
    if (!record || record.sessionId !== sessionId || record.finished) {
      throw httpError(404, '这个问题已结束或不存在', 'question-not-found')
    }
    const offered = new Map((Array.isArray(body.answers) ? body.answers : [])
      .filter(item => item && typeof item.id === 'string')
      .map(item => [item.id, item]))
    const answers = record.questions.map(question => {
      const item = offered.get(String(question.id))
      const selected = Array.isArray(item?.selected)
        ? item.selected.filter(value => typeof value === 'string')
        : []
      const custom = typeof item?.custom === 'string' ? item.custom.trim() : ''
      return { id: String(question.id), selected, ...(custom ? { custom } : {}) }
    })
    this._finishQuestion(record)
    record.resolve({ answers })
    this._sendJson(res, 200, { ok: true })
  }

  _registerDesktopRoutes() {
    const webServer = this.ctx.get('webServer')
    if (!webServer?.register) return
    const register = (path, handler) => {
      try {
        const dispose = webServer.register({
          kind: 'exact',
          path,
          auth: 'required',
          handler: async (req, res) => {
            try {
              await handler(req, res)
            } catch (error) {
              if (!res.writableEnded) this._sendError(res, 500, 'internal', error?.message ?? '手机遥控侧边栏服务出错')
            }
          },
        })
        if (typeof dispose === 'function') this.desktopRoutes.push(dispose)
      } catch (error) {
        this.log(`注册桌面侧边栏路由失败（${path}）：${error?.message ?? error}`)
      }
    }
    register('/phone-remote/pairing', async (req, res) => {
      if (req.method !== 'GET') {
        res.writeHead(405, { allow: 'GET' })
        res.end()
        return
      }
      this._sendJson(res, 200, await this._pairingInfo())
    })
    register('/phone-remote/rotate', async (req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' })
        res.end()
        return
      }
      if (req.headers['x-phone-remote'] !== '1') {
        this._sendError(res, 403, 'csrf', '缺少 X-Phone-Remote 请求头')
        return
      }
      await this.rotateKey()
      this._sendJson(res, 200, { ok: true, ...(await this._pairingInfo()) })
    })
  }

  async close() {
    this.closing = true
    for (const dispose of this.desktopRoutes.splice(0)) {
      try { dispose() } catch {}
    }
    for (const record of this.pendingQuestions.values()) {
      if (!record.finished) {
        record.finished = true
        record.reject(Object.assign(new Error('phone remote closed'), { code: 'ASK_ABORTED' }))
      }
    }
    this.pendingQuestions.clear()
    for (const record of this.pendingApprovals.values()) {
      if (!record.finished) {
        record.finished = true
        record.resolve('unavailable')
      }
    }
    this.pendingApprovals.clear()
    for (const ws of [...this.activeWs]) {
      try { ws.close(1001, 'server closing') } catch {}
    }
    this.activeWs.clear()
    if (this.wss) {
      try { this.wss.close() } catch {}
      this.wss = null
    }
    if (this.tunnel) {
      try { await this.tunnel.stop() } catch {}
    }
    const servers = [this.pairServer, this.server].filter(Boolean)
    this.pairServer = null
    this.server = null
    for (const server of servers) {
      await new Promise(resolve => {
        let done = false
        const finish = () => {
          if (done) return
          done = true
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(finish, 4000)
        timer.unref?.()
        server.close(() => finish())
        try { server.closeAllConnections?.() } catch {}
      })
    }
  }

  // ---------------------------------------------------------------------------
  // HTTP primitives

  _setSecurityHeaders(res) {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
    res.setHeader('Content-Security-Policy', CSP)
  }

  _sendJson(res, status, payload, extra = {}) {
    if (res.writableEnded) return
    const body = JSON.stringify(payload)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(body),
      ...extra,
    })
    res.end(body)
  }

  _sendError(res, status, code, message) {
    this._sendJson(res, status, { error: { code, message } })
  }

  _isDirectLocal(req) {
    if (!isLocalRequestAddress(req.socket.remoteAddress)) return false
    for (const name of LOCAL_ONLY_HEADERS) {
      if (req.headers[name] !== undefined) return false
    }
    const host = String(req.headers.host ?? '').toLowerCase()
    if (host) {
      const hostname = host.startsWith('[')
        ? host.slice(1, host.indexOf(']'))
        : host.split(':')[0]
      if (!localHostNames().has(hostname)) return false
    }
    return true
  }

  _clientIp(req) {
    const cf = req.headers['cf-connecting-ip']
    if (typeof cf === 'string' && cf.trim()) return `cf:${cf.trim()}`
    const forwarded = req.headers['x-forwarded-for']
    if (typeof forwarded === 'string' && forwarded.trim()) {
      return `xff:${forwarded.split(',')[0].trim()}`
    }
    return String(req.socket.remoteAddress ?? 'unknown')
  }

  _failureEntry(ip) {
    const now = Date.now()
    let entry = this.failures.get(ip)
    if (!entry || entry.resetAt < now) {
      entry = { count: 0, resetAt: now + 10 * 60 * 1000, blockedUntil: 0 }
      this.failures.set(ip, entry)
    }
    return entry
  }

  _checkPairingBlocked(ip) {
    const entry = this.failures.get(ip)
    if (entry && entry.blockedUntil > Date.now()) {
      return Math.ceil((entry.blockedUntil - Date.now()) / 1000)
    }
    return 0
  }

  _recordPairingFailure(ip) {
    const entry = this._failureEntry(ip)
    entry.count += 1
    if (entry.count >= 8) entry.blockedUntil = Date.now() + 5 * 60 * 1000
    if (this.failures.size > 5000) {
      const now = Date.now()
      for (const [key, value] of this.failures) {
        if (value.resetAt < now) this.failures.delete(key)
      }
    }
  }

  _isSecure(req) {
    if (req.socket && req.socket.encrypted) return true
    const proto = req.headers['x-forwarded-proto']
    if (typeof proto === 'string') return proto.split(',')[0].trim().toLowerCase() === 'https'
    return false
  }

  _isAuthed(req) {
    if (!this.accessKey) return false
    const cookies = parseCookies(req.headers.cookie)
    const authenticated = verifyCookie(this.accessKey, cookies[COOKIE_NAME]) !== null
    if (authenticated) this.lastPhoneSeen = Date.now()
    return authenticated
  }

  _renewPhoneCookie(req, res) {
    if (!this.accessKey) return null
    const cookies = parseCookies(req.headers.cookie)
    const expiresAt = verifyCookie(this.accessKey, cookies[COOKIE_NAME])
    if (expiresAt === null) return null
    const lifetimeMs = Math.max(1, Number(this.config.cookieDays) || 30) * 24 * 60 * 60 * 1000
    if (expiresAt - Date.now() > lifetimeMs / 2) return null
    const cookie = mintCookie(this.accessKey, this.config.cookieDays)
    res.setHeader('set-cookie', cookieHeader(cookie, { secure: this._isSecure(req) }))
    return cookie
  }

  async _readJson(req) {
    let size = 0
    const chunks = []
    for await (const chunk of req) {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        throw httpError(413, '请求内容过大', 'body-too-large')
      }
      chunks.push(chunk)
    }
    if (chunks.length === 0) return {}
    let value
    try {
      value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      throw httpError(400, '请求 JSON 格式错误', 'bad-json')
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw httpError(400, '请求体必须是 JSON 对象', 'bad-json')
    }
    return value
  }

  _qr(link) {
    let cached = this.qrCache.get(link)
    if (cached) return cached
    cached = QRCode.toString(link, {
      type: 'svg',
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 256,
      color: { dark: '#0d1424', light: '#ffffff' },
    }).then(svg => {
      if (this.qrCache.size > 80) this.qrCache.clear()
      this.qrCache.set(link, Promise.resolve(svg))
      return svg
    })
    this.qrCache.set(link, cached)
    return cached
  }

  _lanInterfaces() {
    const host = this.config.host
    const result = []
    const seen = new Set()
    if (isWildcardHost(host)) {
      const interfaces = os.networkInterfaces()
      for (const [name, entries] of Object.entries(interfaces)) {
        for (const entry of entries ?? []) {
          if (entry.internal) continue
          const family = entry.family === 'IPv4' || entry.family === 4 ? 'IPv4' : 'IPv6'
          const address = normalizeIp(entry.address)
          if (family === 'IPv4' && address.startsWith('169.254.')) continue
          if (family === 'IPv6' && (address.toLowerCase().startsWith('fe80') || address.startsWith('ff'))) continue
          if (seen.has(address)) continue
          seen.add(address)
          result.push({ name, address, family, public: family === 'IPv6' && isPublicIPv6(address) })
        }
      }
    } else if (!isLoopbackHost(host)) {
      const family = isIPv6Address(host) ? 'IPv6' : 'IPv4'
      result.push({ name: 'bind', address: host, family, public: family === 'IPv6' && isPublicIPv6(host) })
    }
    result.sort((a, b) => addressRank(a) - addressRank(b))
    return result
  }

  _publicBaseConfigured() {
    return normalizePublicUrl(this.config.publicUrl)
  }

  async _pairingInfo() {
    const key = this.accessKey
    const lan = []
    for (const item of this._lanInterfaces()) {
      const base = `${this.protocol}//${formatUrlHost(item.address)}:${this.port}`
      const link = `${base}/#k=${key}`
      lan.push({
        name: item.name,
        address: item.address,
        family: item.family,
        public: Boolean(item.public),
        base,
        link,
        qr: await this._qr(link),
      })
    }
    let customPublic = null
    const configured = this._publicBaseConfigured()
    if (configured) {
      const link = `${configured}/#k=${key}`
      customPublic = { base: configured, link, qr: await this._qr(link) }
    }
    const tunnelState = this.tunnel?.snapshot() ?? { status: 'off', url: null, message: '', logs: [] }
    let tunnelLink = null
    let tunnelQr = null
    if (tunnelState.status === 'running' && tunnelState.url) {
      tunnelLink = `${tunnelState.url}/#k=${key}`
      tunnelQr = await this._qr(tunnelLink)
    }
    return {
      version: VERSION,
      device: os.hostname(),
      host: this.config.host,
      port: this.port,
      protocol: this.protocol,
      accessKey: key,
      lan,
      customPublic,
      tunnelEnabled: this.config.tunnel !== 'off',
      tunnel: { ...tunnelState, link: tunnelLink, qr: tunnelQr },
      pairPageUrl: this.pairPageUrl,
    }
  }

  // ---------------------------------------------------------------------------
  // Request routing

  async _handle(req, res) {
    this._setSecurityHeaders(res)
    const method = String(req.method ?? 'GET').toUpperCase()
    let url
    try {
      url = new URL(req.url ?? '/', 'http://localhost')
    } catch {
      this._sendError(res, 400, 'bad-request', '无效请求路径')
      return
    }
    const pathname = url.pathname
    const rawUpload = method === 'POST' && /^\/api\/sessions\/[^/]+\/upload$/.test(pathname)

    if (method === 'POST') {
      if (req.headers['x-phone-remote'] !== '1') {
        this._sendError(res, 403, 'csrf', '缺少 X-Phone-Remote 请求头')
        return
      }
      if (!rawUpload) {
        const contentType = String(req.headers['content-type'] ?? '').toLowerCase()
        if (!contentType.startsWith('application/json')) {
          this._sendError(res, 415, 'content-type', '请求必须是 application/json')
          return
        }
      }
    }

    // Static app shell and public assets (no secrets).
    if (method === 'GET' || method === 'HEAD') {
      if (pathname.startsWith('/pdfjs/')) {
        await this._servePdfjsAsset(res, pathname, method === 'HEAD')
        return
      }
      if (STATIC_ROUTES[pathname]) {
        await this._serveStatic(res, STATIC_ROUTES[pathname], pathname, method === 'HEAD')
        return
      }
      if (pathname === '/icon.svg') {
        await this._serveFile(res, path.join(PACKAGE_DIR, 'icon.svg'), 'image/svg+xml', 'no-cache', method === 'HEAD')
        return
      }
      if (pathname === '/api/client-version' && method === 'GET') {
        res.setHeader('cache-control', 'no-store')
        this._sendJson(res, 200, { build: clientAssetBuild() })
        return
      }
      if (PAIR_ROUTES[pathname]) {
        if (!this._isDirectLocal(req)) {
          this._sendError(res, 404, 'not-found', '未找到')
          return
        }
        await this._serveStatic(res, PAIR_ROUTES[pathname], pathname, method === 'HEAD')
        return
      }
      if (pathname === '/favicon.ico') {
        res.writeHead(204)
        res.end()
        return
      }
    }

    // Local-only pairing and tunnel administration. These endpoints are never
    // reachable through the tunnel, because the local cloudflared hop carries
    // forwarding headers and is therefore not "direct local".
    if (pathname.startsWith('/api/local/')) {
      if (!this._isDirectLocal(req)) {
        this._sendError(res, 404, 'not-found', '未找到')
        return
      }
      await this._handleLocal(req, res, method, pathname)
      return
    }

    // Authentication endpoints.
    if (pathname === '/api/auth/status') {
      if (method !== 'GET') return this._methodNotAllowed(res, 'GET')
      const cookies = parseCookies(req.headers.cookie)
      const expiresAt = verifyCookie(this.accessKey, cookies[COOKIE_NAME])
      const renewed = expiresAt === null ? null : this._renewPhoneCookie(req, res)
      this._sendJson(res, 200, {
        authenticated: expiresAt !== null,
        expiresAt: renewed?.expiresAt ?? expiresAt,
        device: os.hostname(),
        pairPageUrl: this.pairPageUrl,
      })
      return
    }
    if (pathname === '/api/auth/pair') {
      if (method !== 'POST') return this._methodNotAllowed(res, 'POST')
      await this._pair(req, res)
      return
    }
    if (pathname === '/api/auth/logout') {
      if (method !== 'POST') return this._methodNotAllowed(res, 'POST')
      this._sendJson(res, 200, { ok: true }, { 'set-cookie': clearCookieHeader({ secure: this._isSecure(req) }) })
      return
    }

    if (pathname === '/api/health') {
      // Deliberately minimal and unauthenticated; useful for checking that the
      // local listener is alive without revealing configuration or content.
      this._sendJson(res, 200, { ok: true, service: 'dsh-phone-remote', version: VERSION })
      return
    }

    if (!this._isAuthed(req)) {
      this._sendError(res, 401, 'auth/required', '请先用配对密钥登录')
      return
    }
    this._renewPhoneCookie(req, res)

    if (pathname === '/api/bootstrap') {
      if (method !== 'GET') return this._methodNotAllowed(res, 'GET')
      await this._bootstrap(res)
      return
    }

    if (pathname === '/api/token-ledger') {
      if (method !== 'GET') return this._methodNotAllowed(res, 'GET')
      await this._tokenLedgerInfo(res, url)
      return
    }

    if (pathname === '/api/translation') {
      if (method === 'GET') await this._translationStatus(res)
      else if (method === 'POST') await this._translateReasoning(req, res)
      else this._methodNotAllowed(res, 'GET, POST')
      return
    }

    if (pathname === '/api/push/config') {
      if (method !== 'GET') return this._methodNotAllowed(res, 'GET')
      this._sendJson(res, 200, { ok: true, ...(this.pushNotifier?.config() || { enabled: false, publicKey: '', subscriptions: 0 }) })
      return
    }
    if (pathname === '/api/push/subscribe') {
      if (method !== 'POST') return this._methodNotAllowed(res, 'POST')
      await this._pushSubscribe(req, res)
      return
    }
    if (pathname === '/api/push/unsubscribe') {
      if (method !== 'POST') return this._methodNotAllowed(res, 'POST')
      await this._pushUnsubscribe(req, res)
      return
    }
    if (pathname === '/api/push/test') {
      if (method !== 'POST') return this._methodNotAllowed(res, 'POST')
      await this._pushTest(res)
      return
    }

    if (pathname === '/api/subagent-settings') {
      if (method === 'GET') await this._subagentSettings(res)
      else if (method === 'POST') await this._saveSubagentSettings(req, res)
      else this._methodNotAllowed(res, 'GET, POST')
      return
    }

    if (pathname === '/api/plugins') {
      if (method !== 'GET') return this._methodNotAllowed(res, 'GET')
      await this._pluginInfo(res)
      return
    }

    if (pathname === '/api/sessions') {
      if (method !== 'POST') return this._methodNotAllowed(res, 'POST')
      await this._createSession(req, res)
      return
    }

    const match = pathname.match(/^\/api\/sessions\/([^/]+)(?:\/([a-z]+))?$/)
    if (!match) {
      this._sendError(res, 404, 'not-found', '未找到')
      return
    }
    let sessionId
    try {
      sessionId = decodeURIComponent(match[1])
    } catch {
      this._sendError(res, 400, 'bad-request', '无效的会话 ID')
      return
    }
    const action = match[2] ?? ''
    if (!sessionId || sessionId.length > 200) {
      this._sendError(res, 400, 'bad-request', '无效的会话 ID')
      return
    }

    if (action === 'upload') {
      if (method !== 'POST') return this._methodNotAllowed(res, 'POST')
      await this._uploadFile(req, res, sessionId, url)
      return
    }
    if (action === 'fileinfo') {
      if (method !== 'GET') return this._methodNotAllowed(res, 'GET')
      await this._fileInfo(res, sessionId, url)
      return
    }
    if (action === 'file') {
      if (method !== 'GET' && method !== 'HEAD') return this._methodNotAllowed(res, 'GET, HEAD')
      await this._fileRaw(req, res, sessionId, url, method === 'HEAD')
      return
    }
    if (action === 'filepdf') {
      if (method !== 'GET') return this._methodNotAllowed(res, 'GET')
      await this._filePdf(res, sessionId, url)
      return
    }
    if (action === 'filehtml') {
      if (method !== 'GET') return this._methodNotAllowed(res, 'GET')
      await this._fileHtml(res, sessionId, url)
      return
    }
    if (action === 'history') {
      if (method !== 'GET') return this._methodNotAllowed(res, 'GET')
      await this._history(req, res, sessionId)
      return
    }
    if (action === 'state') {
      if (method !== 'GET') return this._methodNotAllowed(res, 'GET')
      await this._state(res, sessionId)
      return
    }
    if (action === 'model') {
      if (method === 'GET') {
        await this._modelInfo(res, sessionId)
      } else if (method === 'POST') {
        await this._selectModel(req, res, sessionId)
      } else {
        this._methodNotAllowed(res, 'GET, POST')
      }
      return
    }
    if (action === 'permission') {
      if (method === 'GET') await this._permissionInfo(res, sessionId)
      else if (method === 'POST') await this._setPermission(req, res, sessionId)
      else this._methodNotAllowed(res, 'GET, POST')
      return
    }
    if (action === 'commands') {
      if (method !== 'GET') return this._methodNotAllowed(res, 'GET')
      await this._listCommands(res, sessionId)
      return
    }
    if (action === 'command') {
      if (method !== 'POST') return this._methodNotAllowed(res, 'POST')
      await this._runCommand(req, res, sessionId)
      return
    }
    if (action === 'question') {
      if (method !== 'POST') return this._methodNotAllowed(res, 'POST')
      await this._answerQuestion(req, res, sessionId)
      return
    }
    if (action === 'approval') {
      if (method !== 'POST') return this._methodNotAllowed(res, 'POST')
      await this._answerApproval(req, res, sessionId)
      return
    }
    if (action === 'team') {
      if (method === 'GET') await this._teamInfo(res, sessionId)
      else if (method === 'POST') await this._setTeam(req, res, sessionId)
      else this._methodNotAllowed(res, 'GET, POST')
      return
    }
    if (action === 'queue') {
      if (method !== 'POST') return this._methodNotAllowed(res, 'POST')
      await this._updateQueue(req, res, sessionId)
      return
    }
    if (action === 'prompt') {
      if (method !== 'POST') return this._methodNotAllowed(res, 'POST')
      await this._prompt(req, res, sessionId)
      return
    }
    if (action === 'cancel') {
      if (method !== 'POST') return this._methodNotAllowed(res, 'POST')
      await this._cancel(res, sessionId)
      return
    }
    if (action === 'rename') {
      if (method !== 'POST') return this._methodNotAllowed(res, 'POST')
      await this._rename(req, res, sessionId)
      return
    }
    if (action === 'archive') {
      if (method !== 'POST') return this._methodNotAllowed(res, 'POST')
      await this._archive(res, sessionId)
      return
    }
    this._sendError(res, 404, 'not-found', '未找到')
  }

  _methodNotAllowed(res, allow) {
    this._sendJson(res, 405, { error: { code: 'method', message: '不支持的请求方法' } }, { allow })
  }

  _failRequest(res, error) {
    const status = Number.isInteger(error?.status) ? error.status : (remoteErrorStatus(error) ?? 500)
    const code = typeof error?.code === 'string' ? error.code : 'request'
    if (status >= 500) {
      this.log(`请求处理异常：${error?.stack ?? errorMessage(error)}`)
    }
    const message = status >= 500 && error?.expose !== true ? '服务器内部错误' : errorMessage(error)
    if (res.headersSent) {
      try { res.end() } catch {}
      return
    }
    this._sendError(res, status, code, message)
  }

  async _serveStatic(res, route, pathname, head) {
    if (route.file !== 'app.html') {
      await this._serveFile(res, path.join(PUBLIC_DIR, route.file), route.type, route.cache, head)
      return
    }
    let data
    try {
      data = await fs.promises.readFile(path.join(PUBLIC_DIR, route.file))
    } catch {
      this._sendError(res, 404, 'not-found', '未找到')
      return
    }
    const build = clientAssetBuild()
    const html = data.toString('utf8')
      .replace('href="/app.css"', `href="/app.css?v=${build}"`)
      .replace('src="/app.js"', `src="/app.js?v=${build}"`)
    const bytes = Buffer.from(html, 'utf8')
    res.writeHead(200, {
      'content-type': route.type,
      'content-length': bytes.length,
      'cache-control': route.cache,
    })
    if (head) res.end()
    else res.end(bytes)
  }

  async _serveFile(res, filePath, contentType, cacheControl, head) {
    let data
    try {
      data = await fs.promises.readFile(filePath)
    } catch {
      this._sendError(res, 404, 'not-found', '未找到')
      return
    }
    res.writeHead(200, {
      'content-type': contentType,
      'content-length': data.length,
      'cache-control': cacheControl,
    })
    if (head) res.end()
    else res.end(data)
  }

  async _servePdfjsAsset(res, pathname, head) {
    let relative
    try { relative = decodeURIComponent(pathname.slice('/pdfjs/'.length)) } catch { relative = '' }
    if (!relative || relative.includes('..') || relative.includes('\\') || relative.includes('\0')) {
      this._sendError(res, 404, 'not-found', '未找到')
      return
    }
    const root = path.join(PUBLIC_DIR, 'pdfjs')
    const file = path.resolve(root, relative)
    if (!file.startsWith(root + path.sep)) {
      this._sendError(res, 404, 'not-found', '未找到')
      return
    }
    const extension = fileExtension(file)
    const types = {
      mjs: 'text/javascript; charset=utf-8', js: 'text/javascript; charset=utf-8',
      css: 'text/css; charset=utf-8', json: 'application/json; charset=utf-8',
      wasm: 'application/wasm', ttf: 'font/ttf', otf: 'font/otf',
      bcmap: 'application/octet-stream', pfb: 'application/octet-stream', icc: 'application/vnd.iccprofile',
    }
    await this._serveFile(res, file, types[extension] || 'application/octet-stream', 'private, max-age=86400', head)
  }

  async _handleLocal(req, res, method, pathname) {
    if (!this.accessKey) {
      this._sendError(res, 503, 'starting', '服务仍在启动')
      return
    }
    if (pathname === '/api/local/pairing') {
      if (method !== 'GET') return this._methodNotAllowed(res, 'GET')
      this._sendJson(res, 200, await this._pairingInfo())
      return
    }
    if (pathname === '/api/local/tunnel/start') {
      if (method !== 'POST') return this._methodNotAllowed(res, 'POST')
      if (!this.tunnel || this.config.tunnel === 'off') {
        this._sendError(res, 409, 'tunnel-off', '公网隧道已在插件配置中关闭')
        return
      }
      this.tunnel.start().catch(() => {})
      this._sendJson(res, 202, { tunnel: this.tunnel.snapshot() })
      return
    }
    if (pathname === '/api/local/tunnel/stop') {
      if (method !== 'POST') return this._methodNotAllowed(res, 'POST')
      if (!this.tunnel) {
        this._sendError(res, 409, 'tunnel-off', '公网隧道不可用')
        return
      }
      await this.tunnel.stop()
      this._sendJson(res, 200, { tunnel: this.tunnel.snapshot() })
      return
    }
    if (pathname === '/api/local/rotate') {
      if (method !== 'POST') return this._methodNotAllowed(res, 'POST')
      await this.rotateKey()
      this._sendJson(res, 200, { ok: true })
      return
    }
    this._sendError(res, 404, 'not-found', '未找到')
  }

  async _pair(req, res) {
    const ip = this._clientIp(req)
    const blockedSeconds = this._checkPairingBlocked(ip)
    if (blockedSeconds > 0) {
      this._sendError(res, 429, 'auth/rate-limited', `尝试次数过多，请 ${blockedSeconds} 秒后再试`)
      return
    }
    let body
    try {
      body = await this._readJson(req)
    } catch (error) {
      this._sendError(res, error.status ?? 400, error.code ?? 'bad-request', errorMessage(error))
      return
    }
    const supplied = typeof body.key === 'string' ? body.key.trim() : ''
    if (!supplied || !safeEqual(supplied, this.accessKey)) {
      this._recordPairingFailure(ip)
      this._sendError(res, 401, 'auth/invalid', '配对密钥不正确')
      return
    }
    this.failures.delete(ip)
    const cookie = mintCookie(this.accessKey, this.config.cookieDays)
    this._sendJson(res, 200, { ok: true, expiresAt: cookie.expiresAt, device: os.hostname() }, {
      'set-cookie': cookieHeader(cookie, { secure: this._isSecure(req) }),
    })
  }

  async _archivedSessionIds() {
    const controller = this.ctx.get('workspaceController')
    if (!controller?.follow) return new Set()
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), 3000)
    timer.unref?.()
    try {
      for await (const frame of controller.follow(abort.signal)) {
        if (frame?.type === 'baseline') {
          const ids = frame.value?.archivedSessionIds
          return new Set(Array.isArray(ids) ? ids.map(String) : [])
        }
        break
      }
    } catch {}
    finally {
      clearTimeout(timer)
      abort.abort()
    }
    return new Set()
  }

  async _bootstrap(res) {
    const sc = this._sc()
    const signal = AbortSignal.timeout(20_000)
    let list
    try {
      list = await sc.list({}, signal)
    } catch (error) {
      throw this._wrapServiceError(error)
    }
    const summaries = Array.isArray(list?.items) ? list.items : []
    const archivedSessionIds = await this._archivedSessionIds()

    let workspaces = []
    try {
      const registry = this.ctx.get('workspaceRegistry')
      if (registry?.list) {
        workspaces = registry.list().map(workspace => {
          let directory = ''
          try {
            // DSH 0.4 moved the directory from Workspace.path into the
            // workspace-owned default environment.
            directory = String(registry.environments?.mainDirectory?.(workspace.defaultEnvironmentId) ?? '')
          } catch {}
          return {
            id: String(workspace.id),
            title: String(workspace.title ?? ''),
            path: directory,
          }
        }).filter(workspace => workspace.path)
      }
    } catch (error) {
      this.log(`读取工作区列表失败：${errorMessage(error)}`)
    }
    if (workspaces.length === 0) {
      const seen = new Set()
      for (const summary of summaries) {
        if (summary.cwd && !seen.has(summary.cwd)) {
          seen.add(summary.cwd)
          workspaces.push({
            id: `cwd:${summary.cwd}`,
            title: path.basename(summary.cwd) || summary.cwd,
            path: summary.cwd,
          })
        }
      }
    }

    let presets = []
    try {
      const registry = this.ctx.get('agentPresets')
      if (registry?.remoteExportList) {
        const roster = await registry.remoteExportList()
        presets = (roster?.presets ?? [])
          .filter(preset => !preset.broken)
          .map(preset => ({
            id: String(preset.id),
            name: String(preset.name ?? preset.id),
            description: String(preset.description ?? ''),
            isDefault: Boolean(preset.isDefault),
          }))
      }
    } catch (error) {
      this.log(`读取助手预设失败：${errorMessage(error)}`)
    }

    const visible = summaries
      .filter(summary => summary && summary.origin !== 'subagent' && !archivedSessionIds.has(String(summary.sessionId)))
      .sort((left, right) => Number(right.updatedAt ?? 0) - Number(left.updatedAt ?? 0))
      .slice(0, this.config.maxSessions)
      .map(summary => ({
        sessionId: String(summary.sessionId),
        title: sessionTitleOf(summary),
        cwd: typeof summary.cwd === 'string' ? summary.cwd : '',
        updatedAt: Number(summary.updatedAt ?? 0),
        running: Boolean(summary.running),
        blank: Boolean(summary.blank),
        agentPreset: typeof summary.agentPreset === 'string' ? summary.agentPreset : '',
      }))

    let defaultCwd = ''
    try {
      // Prefer the directory the user is actually working in (their latest
      // ordinary Session) over the profile directory, which can be unrelated
      // to any project.
      defaultCwd = visible.find(session => session.cwd)?.cwd || ''
    } catch {}
    if (!defaultCwd) {
      try {
        const workingDirectory = this.ctx.get('workingDirectory')
        if (workingDirectory?.defaultDirectory) defaultCwd = String(workingDirectory.defaultDirectory)
      } catch {}
    }
    if (!defaultCwd) defaultCwd = workspaces[0]?.path || process.cwd()

    this._sendJson(res, 200, {
      version: VERSION,
      device: os.hostname(),
      defaultCwd,
      workspaces,
      presets,
      sessions: visible,
      pendingQuestions: this._publicQuestions(),
      pendingApprovals: this._publicApprovals(),
      serverTime: Date.now(),
    })
  }

  _wrapServiceError(error) {
    const status = remoteErrorStatus(error)
    if (status) {
      return httpError(status, errorMessage(error), typeof error?.code === 'string' ? error.code : 'service')
    }
    if (error instanceof Error && error.status) return error
    return httpError(500, 'DSH 服务调用失败', 'service')
  }

  async _createSession(req, res) {
    const sc = this._sc()
    let body
    try {
      body = await this._readJson(req)
    } catch (error) {
      throw error
    }
    const cwd = typeof body.cwd === 'string' ? body.cwd.trim() : ''
    let workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : ''
    if (workspaceId.startsWith('cwd:')) workspaceId = ''
    const agentPreset = typeof body.agentPreset === 'string' ? body.agentPreset.trim() : ''
    if (!cwd && !workspaceId) {
      throw httpError(400, '请选择工作目录', 'cwd-required')
    }
    if (cwd.length > 4096 || workspaceId.length > 300) {
      throw httpError(400, '工作目录参数无效', 'cwd-invalid')
    }
    const request = {}
    // The session controller accepts exactly one location: the Workspace when
    // one was chosen, otherwise the explicit cwd.
    if (workspaceId) request.workspaceId = workspaceId
    else request.cwd = cwd
    if (agentPreset) request.agentPreset = agentPreset
    let created
    try {
      created = await sc.create(request)
    } catch (error) {
      throw this._wrapServiceError(error)
    }
    this._sendJson(res, 200, {
      sessionId: String(created.sessionId),
      agentPreset: typeof created.agentPreset === 'string' ? created.agentPreset : undefined,
    })
  }

  async _updateQueue(req, res, sessionId) {
    const sc = this._sc()
    const body = await this._readJson(req)
    const itemId = typeof body.itemId === 'string' ? body.itemId.trim() : ''
    const action = body.action === 'remove' ? 'remove' : body.action === 'steer' ? 'steer' : body.action === 'edit' ? 'edit' : ''
    if (!itemId) throw httpError(400, '缺少排队消息 ID', 'queue-item')
    if (!action) throw httpError(400, '不支持的排队消息操作', 'queue-action')
    let queueAction = { kind: action }
    if (action === 'edit') {
      const text = typeof body.text === 'string' ? body.text : ''
      if (!text.trim()) throw httpError(400, '排队消息内容不能为空', 'queue-text')
      if (text.length > 100000) throw httpError(413, '排队消息内容过长', 'queue-text-too-long')
      queueAction = { kind: 'edit', content: [{ type: 'text', text }] }
    }
    try {
      await sc.updateQueue({ sessionId, itemId, action: queueAction })
    } catch (error) {
      const mapped = this._wrapServiceError(error)
      if (error?.code === 'session/queue-item-not-found') {
        throw httpError(404, '排队消息已不存在，可能已开始处理', 'queue-item-not-found')
      }
      throw mapped
    }
    this._sendJson(res, 200, { ok: true })
  }

  async _uploadFile(req, res, sessionId, url) {
    const uploads = this.ctx.get('fileUploads')
    if (!uploads?.uploadStream) {
      throw httpError(503, '当前 DSH 未提供文件上传服务', 'upload-unavailable')
    }
    const rawName = String(url.searchParams.get('name') ?? '').replace(/[\u0000-\u001f]/g, '').trim()
    const name = rawName.slice(0, 240) || 'file'
    const abort = new AbortController()
    const onAborted = () => abort.abort()
    req.on('aborted', onAborted)
    let uploaded
    try {
      uploaded = await uploads.uploadStream({ sessionId, data: req, signal: abort.signal, name })
    } catch (error) {
      if (abort.signal.aborted) return
      throw this._wrapServiceError(error)
    } finally {
      req.off('aborted', onAborted)
    }
    if (!uploaded?.receiptId) throw httpError(500, '文件上传没有返回回执', 'upload-failed')
    this._sendJson(res, 200, {
      receiptId: String(uploaded.receiptId),
      file: {
        name: String(uploaded.file?.name ?? name),
        bytes: Number(uploaded.file?.bytes ?? 0),
      },
    })
  }

  async _prompt(req, res, sessionId) {
    const sc = this._sc()
    let body
    try {
      body = await this._readJson(req)
    } catch (error) {
      throw error
    }
    const text = typeof body.text === 'string' ? body.text : ''
    if (text.length > 30000) throw httpError(413, '消息太长（最多 30000 字符）', 'prompt-too-long')
    const mode = body.mode === 'steer' ? 'steer' : 'queue'
    const content = []
    if (text.trim()) content.push({ type: 'text', text })
    if (Array.isArray(body.images)) {
      if (body.images.length > 4) throw httpError(400, '一次最多发送 4 张图片', 'too-many-images')
      for (const image of body.images) {
        if (!image || typeof image !== 'object') continue
        let data = typeof image.data === 'string' ? image.data : ''
        let mediaType = typeof image.mediaType === 'string' ? image.mediaType : ''
        if (data.startsWith('data:')) {
          const comma = data.indexOf(',')
          const header = comma > 0 ? data.slice(5, comma) : ''
          if (header.endsWith(';base64')) mediaType = mediaType || header.slice(0, -7)
          if (comma > 0) data = data.slice(comma + 1)
        }
        if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mediaType)) {
          throw httpError(400, '只支持 PNG、JPEG、WebP 和 GIF 图片', 'image-type')
        }
        if (!data || data.length > 12 * 1024 * 1024) {
          throw httpError(413, '单张图片过大', 'image-too-large')
        }
        const part = { type: 'image', mediaType, data }
        if (typeof image.name === 'string' && image.name.trim()) part.name = image.name.trim().slice(0, 200)
        content.push(part)
      }
    }
    if (Array.isArray(body.files)) {
      if (body.files.length > 20) throw httpError(400, '一次最多发送 20 个文件', 'too-many-files')
      for (const item of body.files) {
        const receiptId = typeof item === 'string' ? item : (typeof item?.receiptId === 'string' ? item.receiptId : '')
        if (!receiptId) continue
        content.push({ type: 'file', receiptId: receiptId.slice(0, 500) })
      }
    }
    if (content.length === 0) throw httpError(400, '消息内容不能为空', 'empty-prompt')

    const request = {
      sessionId,
      requestId: randomUUID(),
      mode,
      content,
    }
    if (typeof body.clientTimeZone === 'string' && body.clientTimeZone.length <= 100) {
      request.clientTimeZone = body.clientTimeZone
    }
    try {
      await sc.prompt(request, AbortSignal.timeout(120_000))
    } catch (error) {
      throw this._wrapServiceError(error)
    }
    this._sendJson(res, 200, { accepted: true })
  }

  async _cancel(res, sessionId) {
    const sc = this._sc()
    let result
    try {
      result = await sc.cancel({ sessionId })
    } catch (error) {
      throw this._wrapServiceError(error)
    }
    this._sendJson(res, 200, result ?? { accepted: true })
  }

  async _rename(req, res, sessionId) {
    const sc = this._sc()
    let body
    try {
      body = await this._readJson(req)
    } catch (error) {
      throw error
    }
    const title = typeof body.title === 'string' ? body.title.trim() : ''
    if (!title) throw httpError(400, '标题不能为空', 'title-empty')
    if (title.length > 200) throw httpError(400, '标题太长', 'title-too-long')
    let result
    try {
      result = await sc.rename({ sessionId, title })
    } catch (error) {
      if (error?.code === 'session/not-found') {
        // Renaming can also be done by the session-title service for a live
        // session. Fall back only when the controller does not expose it.
      }
      throw this._wrapServiceError(error)
    }
    this._sendJson(res, 200, result ?? { title })
  }

  async _archive(res, sessionId) {
    const registry = this.ctx.get('workspaceRegistry')
    if (!registry?.archiveSession) {
      throw httpError(503, '当前 profile 不支持归档会话', 'unavailable')
    }
    try {
      await registry.archiveSession(sessionId, { stopActivity: true })
    } catch (error) {
      throw this._wrapServiceError(error)
    }
    this._sendJson(res, 200, { ok: true })
  }

  async _state(res, sessionId) {
    const sc = this._sc()
    try {
      const state = await sc.state({ sessionId }, AbortSignal.timeout(10_000))
      this._sendJson(res, 200, compactState(state))
    } catch (error) {
      throw this._wrapServiceError(error)
    }
  }

  async _readModelInfo(sc, sessionId) {
    let catalog
    let projections = null
    try {
      // DSH 0.3 moved the catalog from sessionController.modelCatalog() to
      // the global ModelController service (remote namespace `models`).
      // Keep the old path as a fallback for 0.2.x profiles.
      const modelController = this.ctx.get?.('modelController')
      let catalogPromise
      if (modelController && typeof modelController.catalog === 'function') {
        catalogPromise = modelController.catalog()
      } else if (typeof sc.modelCatalog === 'function') {
        catalogPromise = sc.modelCatalog()
      } else {
        throw new Error('当前 DSH 未提供模型目录服务（modelController / sessionController.modelCatalog 均不可用）')
      }
      ;[catalog, projections] = await Promise.all([
        catalogPromise,
        sc.projections({ sessionId }, AbortSignal.timeout(15_000)).catch(() => null),
      ])
    } catch (error) {
      this.log(`读取模型目录失败：${error?.stack ?? errorMessage(error)}`)
      const wrapped = httpError(500, `读取模型目录失败：${errorMessage(error)}`, 'model-catalog')
      wrapped.expose = true
      throw wrapped
    }
    let selection = null
    if (projections && projections.kind !== 'migration-required') {
      const value = projections.values?.modelSelection
      if (value && typeof value === 'object') {
        selection = normalizeSelection(value.next ?? value.lastUsed)
      }
    }
    if (!selection) selection = normalizeSelection(catalog?.default)
    const groups = (Array.isArray(catalog?.groups) ? catalog.groups : [])
      .map(group => ({
        id: String(group.id ?? ''),
        name: String(group.name ?? group.id ?? ''),
        models: (Array.isArray(group.models) ? group.models : [])
          .filter(model => model && typeof model.id === 'string')
          .map(model => {
            const reasoning = model.reasoning && typeof model.reasoning === 'object'
              ? {
                ...(typeof model.reasoning.defaultEffort === 'string'
                  ? { defaultEffort: model.reasoning.defaultEffort }
                  : {}),
                efforts: (Array.isArray(model.reasoning.efforts) ? model.reasoning.efforts : [])
                  .filter(effort => effort && typeof effort.id === 'string')
                  .map(effort => ({
                    id: String(effort.id),
                    name: String(effort.name ?? effort.id),
                    ...(typeof effort.description === 'string' ? { description: effort.description } : {}),
                  })),
              }
              : null
            return {
              id: String(model.id),
              name: String(model.name ?? model.id),
              ...(typeof model.description === 'string' ? { description: model.description } : {}),
              ...(reasoning ? { reasoning } : {}),
            }
          }),
      }))
      .filter(group => group.id && group.models.length > 0)
    return {
      selection,
      catalog: {
        default: normalizeSelection(catalog?.default),
        groups,
        failures: (Array.isArray(catalog?.failures) ? catalog.failures : []).map(failure => ({
          id: String(failure.id ?? ''),
          name: String(failure.name ?? failure.id ?? ''),
          message: String(failure.message ?? ''),
        })).filter(failure => failure.id),
      },
    }
  }

  async _modelInfo(res, sessionId) {
    const sc = this._sc()
    this._sendJson(res, 200, await this._readModelInfo(sc, sessionId))
  }

  async _sessionAddress(sessionId) {
    try {
      const sc = this._sc()
      const list = await sc.list({}, AbortSignal.timeout(5000))
      const summary = (Array.isArray(list?.items) ? list.items : [])
        .find(item => item && String(item.sessionId) === String(sessionId))
      if (summary?.origin === 'subagent' && summary.parentSessionId != null) {
        return {
          kind: 'subagent',
          parentSessionId: String(summary.parentSessionId),
          childSessionId: String(sessionId),
          mode: 'unknown',
        }
      }
    } catch {}
    return { kind: 'session', sessionId }
  }

  async _subagentSessionsFor(sessionId) {
    const sc = this._sc()
    let list
    try { list = await sc.list({}, AbortSignal.timeout(15_000)) }
    catch (error) { throw this._wrapServiceError(error) }
    const summaries = Array.isArray(list?.items) ? list.items : []
    const byParent = new Map()
    for (const summary of summaries) {
      if (!summary || summary.origin !== 'subagent' || summary.parentSessionId == null) continue
      const parent = String(summary.parentSessionId)
      if (!byParent.has(parent)) byParent.set(parent, [])
      byParent.get(parent).push(summary)
    }
    const out = []
    const seen = new Set([sessionId])
    const queue = [{ id: sessionId, depth: 0 }]
    while (queue.length > 0 && out.length < 200) {
      const parent = queue.shift()
      const children = byParent.get(parent.id) || []
      for (const child of children) {
        const id = String(child.sessionId ?? '')
        if (!id || seen.has(id)) continue
        seen.add(id)
        const depth = parent.depth + 1
        out.push({
          sessionId: id,
          parentSessionId: parent.id,
          depth,
          title: sessionTitleOf(child) || '',
          updatedAt: Number(child.updatedAt ?? 0),
          running: Boolean(child.running),
          blank: Boolean(child.blank),
          agentPreset: typeof child.agentPreset === 'string' ? child.agentPreset : '',
        })
        queue.push({ id, depth })
      }
    }
    out.sort((left, right) => Number(right.updatedAt ?? 0) - Number(left.updatedAt ?? 0))
    return out
  }

  async _teamInfo(res, sessionId) {
    const teams = this.ctx.get('agentTeams')
    if (!teams?.isEnabled) throw httpError(503, '当前 DSH 未提供智能体团队服务', 'team-unavailable')
    const agent = await this._resolveSessionAgent(sessionId)
    let enabled
    let tasks = []
    let subagents = []
    try {
      enabled = Boolean(teams.isEnabled(agent))
      if (Array.isArray(teams.listTasks)) tasks = teams.listTasks(agent)
    } catch (error) { throw this._wrapServiceError(error) }
    try { subagents = await this._subagentSessionsFor(sessionId) }
    catch (error) { this.log(`读取子智能体会话列表失败：${errorMessage(error)}`) }
    this._sendJson(res, 200, {
      enabled,
      tasks: (Array.isArray(tasks) ? tasks : []).slice(0, 100).map(task => ({
        id: String(task.id ?? ''),
        subject: String(task.subject ?? ''),
        status: String(task.status ?? 'pending'),
        ownerName: typeof task.ownerName === 'string' ? task.ownerName : '',
        ready: Boolean(task.ready),
        description: String(task.description ?? '').slice(0, 600),
      })),
      subagents,
    })
  }

  async _setTeam(req, res, sessionId) {
    const teams = this.ctx.get('agentTeams')
    if (!teams?.setEnabled) throw httpError(503, '当前 DSH 未提供智能体团队服务', 'team-unavailable')
    const body = await this._readJson(req)
    if (typeof body.enabled !== 'boolean') throw httpError(400, 'enabled 必须是布尔值', 'team-enabled')
    const agent = await this._resolveSessionAgent(sessionId)
    try {
      await teams.setEnabled(agent, body.enabled)
    } catch (error) { throw this._wrapServiceError(error) }
    this._sendJson(res, 200, { enabled: body.enabled })
  }

  async _permissionInfo(res, sessionId) {
    const presets = this.ctx.get('permissionPresets')
    if (!presets?.catalog || !presets?.current) {
      throw httpError(503, '当前 DSH 未提供权限预设服务', 'permission-unavailable')
    }
    const agent = await this._resolveSessionAgent(sessionId)
    let catalog
    let current
    try {
      catalog = presets.catalog()
      current = presets.current(agent.session)
    } catch (error) {
      throw this._wrapServiceError(error)
    }
    const options = (Array.isArray(catalog?.options) ? catalog.options : [])
      .filter(option => option && typeof option.value === 'string')
      .map(option => {
        let spec = null
        try { spec = presets.resolve?.(option.value) ?? null } catch {}
        const description = typeof option.description === 'string' && option.description
          ? option.description
          : spec
            ? `沙箱：${spec.sandbox} · 审批：${spec.approval}`
            : ''
        return {
          value: String(option.value),
          name: String(option.name ?? option.value),
          ...(description ? { description } : {}),
          ...(spec ? { sandbox: String(spec.sandbox), approval: String(spec.approval) } : {}),
        }
      })
    this._sendJson(res, 200, {
      current: String(current ?? ''),
      options,
      ...(typeof catalog?.defaultPreset === 'string' ? { defaultPreset: catalog.defaultPreset } : {}),
    })
  }

  async _setPermission(req, res, sessionId) {
    const presets = this.ctx.get('permissionPresets')
    if (!presets?.catalog || !presets?.setPreset) {
      throw httpError(503, '当前 DSH 未提供权限预设服务', 'permission-unavailable')
    }
    const body = await this._readJson(req)
    const preset = typeof body.preset === 'string' ? body.preset.trim() : ''
    if (!preset) throw httpError(400, '缺少权限预设', 'permission-preset')
    let catalog
    try { catalog = presets.catalog() } catch (error) { throw this._wrapServiceError(error) }
    const options = Array.isArray(catalog?.options) ? catalog.options : []
    if (!options.some(option => option && option.value === preset)) {
      throw httpError(400, '不支持的权限预设', 'permission-preset-unknown')
    }
    let selection
    try {
      selection = await presets.setPreset({ sessionId, preset })
    } catch (error) {
      throw this._wrapServiceError(error)
    }
    this._sendJson(res, 200, {
      selected: typeof selection?.currentValue === 'string' ? selection.currentValue : preset,
    })
  }

  async _resolveSessionAgent(sessionId) {
    const sc = this._sc()
    let resolved
    try {
      resolved = await sc.resolveAgent(sessionId)
    } catch (error) {
      throw this._wrapServiceError(error)
    }
    if (resolved && resolved.error) throw this._wrapServiceError(resolved.error)
    if (!resolved || !resolved.agent) throw httpError(503, '会话尚未就绪', 'unavailable')
    return resolved.agent
  }

  async _listCommands(res, sessionId) {
    const registry = this.ctx.get('commands')
    if (!registry?.list) throw httpError(503, '当前 DSH 未提供指令服务', 'commands-unavailable')
    const agent = await this._resolveSessionAgent(sessionId)
    let descriptors
    try {
      descriptors = await registry.list(agent)
    } catch (error) {
      throw this._wrapServiceError(error)
    }
    const commands = (Array.isArray(descriptors) ? descriptors : [])
      .filter(command => command && typeof command.name === 'string')
      .map(command => ({
        name: String(command.name),
        description: String(command.description ?? ''),
        ...(typeof command.definitionId === 'string' ? { definitionId: command.definitionId } : {}),
        ...(command.input && typeof command.input === 'object'
          ? {
            input: {
              hint: String(command.input.hint ?? ''),
              ...(command.input.attachments === true ? { attachments: true } : {}),
            },
          }
          : {}),
      }))
    this._sendJson(res, 200, { commands })
  }

  _encodedCommandImages(images) {
    const result = []
    if (!Array.isArray(images)) return result
    if (images.length > 4) throw httpError(400, '一次最多附带 4 张图片', 'too-many-images')
    for (const image of images) {
      if (!image || typeof image !== 'object') continue
      let data = typeof image.data === 'string' ? image.data : ''
      let mediaType = typeof image.mediaType === 'string' ? image.mediaType : ''
      if (data.startsWith('data:')) {
        const comma = data.indexOf(',')
        const header = comma > 0 ? data.slice(5, comma) : ''
        if (header.endsWith(';base64')) mediaType = mediaType || header.slice(0, -7)
        if (comma > 0) data = data.slice(comma + 1)
      }
      if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mediaType)) {
        throw httpError(400, '只支持 PNG、JPEG、WebP 和 GIF 图片', 'image-type')
      }
      if (!data || data.length > 12 * 1024 * 1024) {
        throw httpError(413, '单张图片过大', 'image-too-large')
      }
      const part = { type: 'image', mediaType, data }
      if (typeof image.name === 'string' && image.name.trim()) part.name = image.name.trim().slice(0, 200)
      result.push(part)
    }
    return result
  }

  async _runCommand(req, res, sessionId) {
    const registry = this.ctx.get('commands')
    if (!registry?.execute) throw httpError(503, '当前 DSH 未提供指令服务', 'commands-unavailable')
    const body = await this._readJson(req)
    const line = typeof body.line === 'string' ? body.line : ''
    if (!line.startsWith('/') || line.length > 10000) {
      throw httpError(400, '指令格式无效', 'command-invalid')
    }
    const attachments = this._encodedCommandImages(body.images)
    if (Array.isArray(body.files)) {
      if (body.files.length > 20) throw httpError(400, '一次最多附带 20 个文件', 'too-many-files')
      for (const item of body.files) {
        const receiptId = typeof item === 'string' ? item : (typeof item?.receiptId === 'string' ? item.receiptId : '')
        if (!receiptId) continue
        attachments.push({ type: 'file', receiptId: receiptId.slice(0, 500) })
      }
    }
    const agent = await this._resolveSessionAgent(sessionId)
    let execution
    try {
      execution = await registry.execute(agent, line, attachments, AbortSignal.timeout(300_000))
    } catch (error) {
      throw this._wrapServiceError(error)
    }
    if (execution === undefined || execution === null) {
      this._sendJson(res, 200, { handled: false })
      return
    }
    const result = execution.result
    this._sendJson(res, 200, {
      handled: true,
      commandId: String(execution.commandId),
      line,
      result: {
        kind: result?.kind === 'error' ? 'error' : 'success',
        ...(typeof result?.text === 'string' ? { text: result.text } : {}),
      },
    })
  }

  async _selectModel(req, res, sessionId) {
    const sc = this._sc()
    const body = await this._readJson(req)
    const provider = typeof body.provider === 'string' ? body.provider.trim() : ''
    const model = typeof body.model === 'string' ? body.model.trim() : ''
    const reasoningEffort = typeof body.reasoningEffort === 'string' && body.reasoningEffort.trim()
      ? body.reasoningEffort.trim()
      : undefined
    if (!provider || !model) {
      throw httpError(400, '请选择模型', 'model-required')
    }
    if (provider.length > 200 || model.length > 200 || (reasoningEffort && reasoningEffort.length > 100)) {
      throw httpError(400, '模型参数无效', 'model-invalid')
    }
    const request = { sessionId, provider, model }
    if (reasoningEffort !== undefined) request.reasoningEffort = reasoningEffort
    let result
    try {
      result = await sc.selectModel(request)
    } catch (error) {
      throw this._wrapServiceError(error)
    }
    this._sendJson(res, 200, {
      selected: normalizeSelection(result?.selected ?? request) ?? request,
    })
  }

  _fileWorkspace() {
    const wf = this.ctx.get('workspaceFiles')
    if (!wf) throw httpError(503, '当前 DSH 未提供文件读取服务', 'files-unavailable')
    return wf
  }

  _fileRequestPath(url) {
    const value = url.searchParams.get('path')
    if (typeof value !== 'string' || value.length === 0) throw httpError(400, '缺少文件路径', 'file-path')
    if (value.length > 4096 || value.includes('\0')) throw httpError(400, '文件路径无效', 'file-path')
    return expandHomePath(value)
  }

  async _fileScope(sessionId) {
    const wf = this._fileWorkspace()
    let scope
    try {
      scope = await wf.scopeOf(sessionId, AbortSignal.timeout(10_000))
    } catch (error) {
      throw this._wrapServiceError(error)
    }
    if (!scope) throw httpError(404, '找不到这个会话的工作目录', 'file-scope-not-found')
    return { wf, scope }
  }

  _fileLocation(scope, filePath) {
    const roots = Array.isArray(scope?.roots) ? scope.roots : []
    const firstRoot = roots.find(root => root && typeof root.rootDir === 'string' && root.rootDir) || null
    let absolute = String(filePath ?? '')
    if (!path.isAbsolute(absolute) && firstRoot) absolute = path.resolve(firstRoot.rootDir, absolute)
    let matched = null
    if (path.isAbsolute(absolute)) {
      for (const root of roots) {
        if (!root || typeof root.rootDir !== 'string' || !root.rootDir) continue
        const relative = path.relative(root.rootDir, absolute)
        if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) { matched = root; break }
      }
    }
    const root = matched || firstRoot
    const hostId = root?.host?.kind === 'exec-host' && typeof root.host.id === 'string' ? root.host.id : undefined
    return { ...(hostId ? { hostId } : {}), path: absolute }
  }

  async _fileStat(wf, scope, filePath) {
    try {
      return await wf.stat(scope, this._fileLocation(scope, filePath), AbortSignal.timeout(15_000))
    } catch (error) {
      throw this._wrapServiceError(error)
    }
  }

  async _readAllFileBytes(wf, scope, filePath, size, limit) {
    if (size !== null && size > limit) {
      throw httpError(413, '文件过大，无法在线预览，请下载查看', 'file-too-large')
    }
    if (size === 0) return Buffer.alloc(0)
    const location = this._fileLocation(scope, filePath)
    const chunks = []
    let offset = 0
    for (;;) {
      const remaining = size === null ? null : size - offset
      if (remaining !== null && remaining <= 0) break
      const want = remaining === null ? 512 * 1024 : Math.min(512 * 1024, remaining)
      let part
      try {
        part = await wf.readBytes(scope, location, { range: { offset, length: want } }, AbortSignal.timeout(30_000))
      } catch (error) {
        throw this._wrapServiceError(error)
      }
      const data = part?.data
      if (!data || data.byteLength === 0) break
      offset += data.byteLength
      if (offset > limit) {
        throw httpError(413, '文件过大，无法在线预览，请下载查看', 'file-too-large')
      }
      chunks.push(Buffer.from(data.buffer, data.byteOffset, data.byteLength))
      if (part.eof) break
    }
    return Buffer.concat(chunks)
  }

  async _fileInfo(res, sessionId, url) {
    const filePath = this._fileRequestPath(url)
    const { wf, scope } = await this._fileScope(sessionId)
    const stat = await this._fileStat(wf, scope, filePath)
    const absolute = String(stat.absolutePath ?? filePath)
    const name = path.basename(absolute)
    const extension = fileExtension(name)
    const officeAvailable = Boolean(this.ctx.get('officeKit')?.render)
    let kind = fileKind(extension, name)
    if (kind === 'office' && !officeAvailable) kind = 'download'
    this._sendJson(res, 200, {
      name,
      path: absolute,
      extension,
      kind,
      bytes: Number.isFinite(Number(stat.bytes)) ? Number(stat.bytes) : null,
      version: String(stat.version ?? ''),
      previewLimit: FILE_LIMITS,
      officeAvailable,
    })
  }

  async _fileRaw(req, res, sessionId, url, head) {
    const filePath = this._fileRequestPath(url)
    const { wf, scope } = await this._fileScope(sessionId)
    const stat = await this._fileStat(wf, scope, filePath)
    const absolute = String(stat.absolutePath ?? filePath)
    const name = path.basename(absolute)
    const extension = fileExtension(name)
    const kind = fileKind(extension, name)
    const size = Number.isFinite(Number(stat.bytes)) ? Number(stat.bytes) : null
    const location = this._fileLocation(scope, filePath)
    let range = null
    if (size !== null && typeof req.headers.range === 'string' && req.headers.range.trim()) {
      const parsed = parseRangeHeader(req.headers.range, size)
      if (parsed === undefined) {
        res.writeHead(416, { 'content-range': `bytes */${size}`, 'accept-ranges': 'bytes' })
        res.end()
        return
      }
      range = parsed
    }
    const start = range ? range.start : 0
    const end = range ? range.end : (size !== null ? size - 1 : null)
    const length = size !== null ? Math.max(0, end - start + 1) : null
    const status = range?.partial ? 206 : 200
    const download = url.searchParams.get('download') === '1'
    const headers = {
      'content-type': fileMime(extension, kind),
      'content-disposition': contentDisposition(download ? 'attachment' : 'inline', name),
      'cache-control': 'private, no-store',
      'accept-ranges': 'bytes',
      ...(length !== null ? { 'content-length': String(length) } : {}),
      ...(range ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}),
    }
    if (extension === 'svg') {
      headers['content-security-policy'] = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:"
    }
    res.writeHead(status, headers)
    if (head || length === 0) {
      res.end()
      return
    }
    let offset = start
    let remaining = length
    try {
      while (remaining === null || remaining > 0) {
        const want = remaining === null ? 512 * 1024 : Math.min(512 * 1024, remaining)
        if (want <= 0) break
        const part = await wf.readBytes(
          scope,
          location,
          { range: { offset, length: want } },
          AbortSignal.timeout(60_000),
        )
        const data = part?.data
        if (!data || data.byteLength === 0) break
        const chunk = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
        if (!res.write(chunk)) await new Promise(resolve => res.once('drain', resolve))
        offset += chunk.length
        if (remaining !== null) remaining -= chunk.length
        if (part.eof) break
      }
      res.end()
    } catch (error) {
      this.log(`读取文件流失败：${filePath}：${errorMessage(error)}`)
      try { res.destroy(error) } catch {}
    }
  }

  async _filePdf(res, sessionId, url) {
    const filePath = this._fileRequestPath(url)
    const { wf, scope } = await this._fileScope(sessionId)
    const stat = await this._fileStat(wf, scope, filePath)
    const absolute = String(stat.absolutePath ?? filePath)
    const name = path.basename(absolute)
    const extension = fileExtension(name)
    if (!FILE_OFFICE_EXTENSIONS.has(extension)) {
      throw httpError(400, '这个文件不是可转换的 Office 文档', 'file-not-office')
    }
    const office = this.ctx.get('officeKit')
    if (!office?.render) throw httpError(503, 'Office 预览服务不可用', 'office-unavailable')
    let result
    try {
      // DSH 0.4 requires an absolute Office path for document rendering.
      result = await office.render(scope, String(stat.absolutePath ?? this._fileLocation(scope, filePath).path), 'foreground', AbortSignal.timeout(120_000))
    } catch (error) {
      this.log(`Office 文件转换失败（${filePath}）：${error?.stack ?? errorMessage(error)}`)
      throw httpError(422, `Office 文件转换失败：${errorMessage(error)}`, 'office-convert-failed')
    }
    const bytes = result?.data
    if (!bytes || bytes.byteLength === 0) {
      throw httpError(422, 'Office 文件转换结果为空', 'office-convert-empty')
    }
    const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    res.writeHead(200, {
      'content-type': 'application/pdf',
      'content-disposition': contentDisposition('inline', `${name}.pdf`),
      'content-length': String(data.length),
      'cache-control': 'private, no-store',
    })
    res.end(data)
  }

  async _fileHtml(res, sessionId, url) {
    const filePath = this._fileRequestPath(url)
    const { wf, scope } = await this._fileScope(sessionId)
    const stat = await this._fileStat(wf, scope, filePath)
    const absolute = String(stat.absolutePath ?? filePath)
    const name = path.basename(absolute)
    const extension = fileExtension(name)
    if (extension !== 'html' && extension !== 'htm' && extension !== 'xhtml') {
      throw httpError(400, '这个文件不是 HTML 文档', 'file-not-html')
    }
    const size = Number.isFinite(Number(stat.bytes)) ? Number(stat.bytes) : null
    let bytes = await this._readAllFileBytes(wf, scope, filePath, size, 24 * 1024 * 1024)
    // Self-contained deliverable HTML often omits a viewport meta. Embedded in
    // a phone-sized iframe it would otherwise lay out at half/odd width.
    // Add only a preview-time viewport hint; the downloadable source is untouched.
    const html = bytes.toString('utf8')
    if (!/<meta\b[^>]*name\s*=\s*["']viewport["']/i.test(html)) {
      const requestedWidth = Number(url.searchParams.get('vw'))
      const width = Number.isFinite(requestedWidth) && requestedWidth >= 240 && requestedWidth <= 2000
        ? Math.round(requestedWidth)
        : null
      const viewport = width === null
        ? 'width=device-width, initial-scale=1'
        : `width=${width}, initial-scale=1`
      const injected = html.replace(/<head\b[^>]*>/i, head => `${head}<meta name="viewport" content="${viewport}">`)
      if (injected !== html) bytes = Buffer.from(injected, 'utf8')
    }
    res.setHeader('X-Frame-Options', 'SAMEORIGIN')
    res.setHeader('Content-Security-Policy', [
      'sandbox allow-scripts allow-forms allow-modals allow-popups',
      'default-src * data: blob:',
      "script-src * 'unsafe-inline' 'unsafe-eval' data: blob:",
      "style-src * 'unsafe-inline' data: blob:",
      'img-src * data: blob:',
      'font-src * data: blob:',
      'connect-src * data: blob:',
      'media-src * data: blob:',
      'worker-src * data: blob:',
      'frame-src * data: blob:',
      'object-src * data: blob:',
      "frame-ancestors 'self'",
    ].join('; '))
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-disposition': contentDisposition('inline', name),
      'content-length': String(bytes.length),
      'cache-control': 'private, no-store',
    })
    res.end(bytes)
  }

  async _history(req, res, sessionId) {
    const sc = this._sc()
    const url = new URL(req.url ?? '/', 'http://localhost')
    const beforeRaw = url.searchParams.get('beforeSeq')
    const beforeSeq = beforeRaw === null ? undefined : Number(beforeRaw)
    if (beforeSeq !== undefined && (!Number.isFinite(beforeSeq) || beforeSeq < 0)) {
      throw httpError(400, 'beforeSeq 无效', 'bad-before-seq')
    }
    const request = {
      address: await this._sessionAddress(sessionId),
      maxMessages: 80,
      turnWindow: { minMessages: 50, minTurns: 2 },
    }
    if (beforeSeq !== undefined) request.beforeSeq = Math.floor(beforeSeq)
    let page
    try {
      page = await sc.events(request, AbortSignal.timeout(30_000))
    } catch (error) {
      throw this._wrapServiceError(error)
    }
    this._sendJson(res, 200, {
      cursor: Number(page.cursor ?? 0),
      hasMore: Boolean(page.hasMore),
      records: (page.records ?? []).map(record => normalizeEvent(record?.event)).filter(Boolean),
    })
  }

  _rejectUpgrade(socket, status, message) {
    try {
      socket.write(`HTTP/1.1 ${status} ${message ?? 'Error'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
    } catch {}
    try { socket.destroy() } catch {}
  }

  _handleUpgrade(req, socket, head) {
    socket.on('error', () => { try { socket.destroy() } catch {} })
    let url
    try {
      url = new URL(req.url ?? '/', 'http://localhost')
    } catch {
      this._rejectUpgrade(socket, 400, 'Bad Request')
      return
    }
    const match = url.pathname.match(/^\/api\/sessions\/([^/]+)\/ws$/)
    if (!match) {
      this._rejectUpgrade(socket, 404, 'Not Found')
      return
    }
    if (!this._isAuthed(req)) {
      this._rejectUpgrade(socket, 401, 'Unauthorized')
      return
    }
    // Browsers attach Origin to WebSocket handshakes. Requiring same-host
    // Origin prevents cross-site WebSocket hijacking even if a browser were to
    // ignore SameSite=Strict.
    const origin = req.headers.origin
    if (typeof origin === 'string' && origin !== '') {
      let originHost
      try {
        originHost = new URL(origin).host
      } catch {
        this._rejectUpgrade(socket, 403, 'Forbidden')
        return
      }
      const allowedHosts = new Set([String(req.headers.host ?? '')])
      if (typeof req.headers['x-forwarded-host'] === 'string') {
        for (const host of req.headers['x-forwarded-host'].split(',')) allowedHosts.add(host.trim())
      }
      if (!allowedHosts.has(originHost)) {
        this._rejectUpgrade(socket, 403, 'Forbidden')
        return
      }
    }
    let sessionId
    try {
      sessionId = decodeURIComponent(match[1])
    } catch {
      this._rejectUpgrade(socket, 400, 'Bad Request')
      return
    }
    if (!sessionId || sessionId.length > 200) {
      this._rejectUpgrade(socket, 400, 'Bad Request')
      return
    }
    if (!this.wss) {
      this._rejectUpgrade(socket, 503, 'Service Unavailable')
      return
    }
    this.wss.handleUpgrade(req, socket, head, ws => {
      this._handleSocket(ws, sessionId)
    })
  }

  _handleSocket(ws, sessionId) {
    const abort = new AbortController()
    let closed = false
    let stateTimer = null
    let heartbeatTimer = null
    let lastState = ''
    let polling = false
    let currentStats = null
    let currentUsage = null
    let currentContextPressure = null
    let currentContextBreakdown = null
    let currentTitle = ''
    let lastAssistantText = ''
    let projectionWatcherStarted = false

    const send = payload => {
      if (closed || ws.readyState !== WebSocket.OPEN) return
      try {
        ws.send(JSON.stringify(payload))
      } catch {
        cleanup()
      }
    }

    const cleanup = () => {
      if (closed) return
      closed = true
      abort.abort()
      if (stateTimer) clearInterval(stateTimer)
      if (heartbeatTimer) clearInterval(heartbeatTimer)
      this.activeWs.delete(ws)
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close(1000)
      } catch {}
    }

    this.activeWs.add(ws)
    ws.on('close', cleanup)
    ws.on('error', cleanup)
    ws.on('message', raw => {
      try {
        const message = JSON.parse(String(raw))
        if (message?.t === 'presence') ws.phoneVisible = message.visible === true
      } catch {}
    })

    heartbeatTimer = setInterval(() => {
      if (!closed && ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify({ t: 'ping' })) } catch { cleanup() }
      }
    }, WS_HEARTBEAT_MS)
    heartbeatTimer.unref?.()

    let sc
    try {
      sc = this._sc()
    } catch (error) {
      send({ t: 'error', code: 'unavailable', message: errorMessage(error) })
      cleanup()
      return
    }

    const startProjectionWatcher = () => {
      if (projectionWatcherStarted || typeof sc.observeProjections !== 'function') return
      projectionWatcherStarted = true
      void (async () => {
        try {
          for await (const frame of sc.observeProjections({ sessionId }, abort.signal)) {
            if (closed) break
            if (frame?.type !== 'projection' || !Array.isArray(frame.changes)) continue
            let statsRelevant = false
            let contextRelevant = false
            for (const change of frame.changes) {
              if (change?.key === 'sessionStats') {
                currentStats = normalizeSessionStats(change.val)
                statsRelevant = true
              } else if (change?.key === 'tokenUsage') {
                currentUsage = normalizeTokenUsage(change.val)
                statsRelevant = true
              } else if (change?.key === 'contextPressure') {
                currentContextPressure = normalizeContextPressure(change.val)
                contextRelevant = true
              } else if (change?.key === 'contextBreakdown') {
                currentContextBreakdown = normalizeContextBreakdown(change.val)
                contextRelevant = true
              }
            }
            if (statsRelevant) send({ t: 'stats', stats: currentStats, usage: currentUsage })
            if (contextRelevant) send({
              t: 'context',
              contextPressure: currentContextPressure,
              contextBreakdown: currentContextBreakdown,
            })
          }
        } catch (error) {
          if (!closed && error?.name !== 'AbortError') {
            this.log(`读取会话统计投影失败（${sessionId}）：${errorMessage(error)}`)
          }
        }
      })()
    }

    const pollState = async () => {
      if (closed || polling) return
      polling = true
      try {
        const state = await sc.state({ sessionId }, AbortSignal.timeout(5000))
        const compact = compactState(state)
        const serialized = JSON.stringify(compact)
        if (serialized !== lastState) {
          lastState = serialized
          send({ t: 'state', ...compact })
        }
      } catch (error) {
        if (error?.code === 'session/not-found') {
          send({ t: 'error', code: 'session/not-found', message: '会话不存在' })
          cleanup()
        }
      } finally {
        polling = false
      }
    }

    stateTimer = setInterval(() => { void pollState() }, STATE_POLL_MS)
    stateTimer.unref?.()

    void (async () => {
      await pollState()
      try {
        for await (const frame of sc.follow({
          address: await this._sessionAddress(sessionId),
          assistantStream: true,
          maxMessages: 120,
          turnWindow: { minMessages: 50, minTurns: 2 },
        }, abort.signal)) {
          if (closed) break
          if (frame?.type === 'snapshot') {
            const header = frame.header ?? {}
            const allRecords = (frame.records ?? []).map(record => normalizeEvent(record?.event)).filter(Boolean)
            const records = allRecords.length > MAX_SNAPSHOT_RECORDS
              ? allRecords.slice(-MAX_SNAPSHOT_RECORDS)
              : allRecords
            const projectionValues = frame.projections?.values ?? {}
            currentStats = normalizeSessionStats(projectionValues.sessionStats)
            currentUsage = normalizeTokenUsage(projectionValues.tokenUsage)
            currentContextPressure = normalizeContextPressure(projectionValues.contextPressure)
            currentContextBreakdown = normalizeContextBreakdown(projectionValues.contextBreakdown)
            currentTitle = typeof projectionValues.title === 'string' ? projectionValues.title : ''
            lastAssistantText = ''
            send({
              t: 'snapshot',
              header: {
                id: String(header.id ?? sessionId),
                cwd: typeof header.cwd === 'string' ? header.cwd : '',
                createdAt: Number(header.createdAt ?? 0),
                agentPreset: typeof header.agentPreset === 'string' ? header.agentPreset : '',
              },
              cursor: Number(frame.cursor ?? -1),
              hasMore: Boolean(frame.hasMore) || allRecords.length > MAX_SNAPSHOT_RECORDS,
              title: typeof projectionValues.title === 'string' ? projectionValues.title : '',
              stats: currentStats,
              usage: currentUsage,
              contextPressure: currentContextPressure,
              contextBreakdown: currentContextBreakdown,
              pendingQuestions: this._publicQuestions(),
              pendingApprovals: this._publicApprovals(),
              records,
              assistantStream: summarizeAssistantStream(frame.assistantStream),
            })
            startProjectionWatcher()
          } else if (frame?.type === 'event') {
            const event = normalizeEvent(frame.event)
            if (event) {
              send({ t: 'event', event })
              if (event.type === 'title') currentTitle = event.title || currentTitle
              if (event.type === 'assistant' && typeof event.text === 'string' && event.text.trim()) {
                lastAssistantText = event.text.replace(/\s+/g, ' ').trim()
              }
              if (event.type === 'turn-end') {
                const endedWithError = event.reasonKind === 'error'
                const body = endedWithError
                  ? `执行出错：${event.errorMessage || '未知错误'}`.slice(0, 180)
                  : event.reasonKind === 'completed' && lastAssistantText
                    ? lastAssistantText.slice(0, 180)
                    : '本轮执行已结束。'
                this._notifyPhone({
                  title: currentTitle || 'DSH 回复完成',
                  body,
                  tag: `turn:${sessionId}`,
                  url: `/#chat=${encodeURIComponent(sessionId)}`,
                  icon: '/icon-192.png',
                })
                lastAssistantText = ''
              }
            }
          } else if (frame?.type === 'assistant-stream') {
            const streamFrame = normalizeAssistantFrame(frame.frame)
            if (streamFrame) send({ t: 'assistant-stream', frame: streamFrame })
          }
        }
        cleanup()
      } catch (error) {
        if (!closed) {
          this.log(`会话流结束异常（${sessionId}）：${errorMessage(error)}`)
          send({
            t: 'error',
            code: typeof error?.code === 'string' ? error.code : 'stream',
            message: errorMessage(error),
          })
        }
        cleanup()
      }
    })()
  }

}

export { PhoneRemoteServer, generateSelfSignedCertificate }
export default PhoneRemoteServer
