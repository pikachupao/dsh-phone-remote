#!/usr/bin/env node
/**
 * Local-only privacy check for this repository.
 *
 * It compares tracked files (and, with --history, every blob in git history)
 * against identity values that exist on the current machine: account name,
 * home path, host name, network addresses, global git identity, the current
 * DSH session id, and — when the local phone-remote pairing API is reachable —
 * its current access key, device name and links. It also looks for generic
 * patterns such as absolute home paths, private keys, common API tokens and
 * long `#k=` pairing fragments.
 *
 * The identity values are read and compared locally only. They are never
 * printed or sent anywhere; findings only name the value's category and the
 * file/object path. Exit code 1 means: do not publish this state.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'

const history = process.argv.includes('--history')
const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
process.chdir(root)

const findings = new Map()
function report(label, where) {
  const key = `${label}\u0000${where}`
  if (!findings.has(key)) findings.set(key, { label, where })
}

// Identity values that must never appear in the public repository ---------
const identities = new Map()
function addIdentity(label, value, minimum = 4) {
  if (typeof value !== 'string') return
  const text = value.trim().toLowerCase()
  if (text.length < minimum) return
  if (['127.0.0.1', '0.0.0.0', '::1', '::', 'localhost', '00:00:00:00:00:00'].includes(text)) return
  identities.set(text, label)
}
for (const value of [os.userInfo().username, process.env.USER, os.hostname(), os.homedir(), process.env.DSH_SESSION_ID]) {
  addIdentity('local account/identity', value)
}
for (const [label, command, args] of [
  ['global git name', 'git', ['config', '--global', '--get', 'user.name']],
  ['global git email', 'git', ['config', '--global', '--get', 'user.email']],
  ['github user setting', 'git', ['config', '--global', '--get', 'github.user']],
]) {
  try {
    addIdentity(label, execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))
  } catch { /* not configured */ }
}
for (const entries of Object.values(os.networkInterfaces())) {
  for (const entry of entries || []) {
    addIdentity('local network address', entry.address)
    addIdentity('local network MAC', entry.mac)
    addIdentity('local network MAC (compact)', String(entry.mac || '').replace(/:/g, ''))
  }
}

let pairingStatus = 'not checked'
try {
  const response = await fetch(process.env.PHONE_REMOTE_PAIRING_URL || 'http://127.0.0.1:8788/api/local/pairing', {
    signal: AbortSignal.timeout(1500),
  })
  if (response.ok) {
    const pairing = await response.json()
    addIdentity('current pairing key', pairing.accessKey)
    addIdentity('current device name', pairing.device)
    addIdentity('current device hostname', os.hostname())
    for (const item of Array.isArray(pairing.lan) ? pairing.lan : []) {
      addIdentity('current network address', item.address)
      addIdentity('current pairing link', item.link)
      addIdentity('current pairing base URL', item.base)
    }
    if (pairing.customPublic) {
      addIdentity('current custom pairing link', pairing.customPublic.link)
      addIdentity('current custom pairing base URL', pairing.customPublic.base)
    }
    if (pairing.tunnel?.link) addIdentity('current tunnel pairing link', pairing.tunnel.link)
    pairingStatus = `read (${identities.size} identity values total)`
  } else {
    pairingStatus = `HTTP ${response.status} (skipped)`
  }
} catch {
  pairingStatus = 'unavailable (skipped runtime key/address values)'
}

const genericChecks = [
  { label: 'absolute user path', pattern: /(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)/i },
  { label: 'private key block', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { label: 'credential-like API token', pattern: /(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})/ },
  { label: 'long pairing link fragment', pattern: /#k=[A-Za-z0-9_-]{20,}/ },
]

function scanBuffer(buffer, where) {
  const text = buffer.toString('utf8').toLowerCase()
  for (const [value, label] of identities) {
    if (text.includes(value)) report(label, where)
  }
  for (const check of genericChecks) {
    if (check.pattern.test(text)) report(check.label, where)
  }
}

const tracked = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean)
for (const file of tracked) {
  let buffer
  try { buffer = fs.readFileSync(file) } catch { continue }
  scanBuffer(buffer, file)
}

let blobCount = 0
if (history) {
  const objectLines = execFileSync('git', ['rev-list', '--objects', '--all'], { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 }).split('\n').filter(Boolean)
  const paths = new Map()
  const shas = []
  for (const line of objectLines) {
    const space = line.indexOf(' ')
    const sha = space < 0 ? line : line.slice(0, space)
    const name = space < 0 ? '' : line.slice(space + 1)
    shas.push(sha)
    paths.set(sha, name || '(commit/tree)')
  }
  const types = spawnSync('git', ['cat-file', '--batch-check=%(objectname) %(objecttype)'], {
    input: shas.join('\n') + '\n', encoding: 'utf8', maxBuffer: 128 * 1024 * 1024, cwd: root,
  })
  if (types.status !== 0) throw new Error(`git cat-file --batch-check failed: ${types.stderr || 'unknown error'}`)
  const blobs = types.stdout.split('\n').map(line => line.split(' ')).filter(parts => parts[1] === 'blob').map(parts => parts[0])
  blobCount = blobs.length
  const contents = spawnSync('git', ['cat-file', '--batch'], {
    input: blobs.join('\n') + '\n', maxBuffer: 512 * 1024 * 1024, cwd: root,
  })
  if (contents.status !== 0) throw new Error(`git cat-file --batch failed: ${contents.stderr || 'unknown error'}`)
  const out = contents.stdout
  let position = 0
  while (position < out.length) {
    const newline = out.indexOf(10, position)
    if (newline < 0) break
    const header = out.subarray(position, newline).toString('utf8')
    if (header.endsWith(' missing')) break
    const parts = header.split(' ')
    const sha = parts[0]
    const size = Number(parts[2])
    position = newline + 1
    if (!Number.isFinite(size) || position + size > out.length) break
    scanBuffer(out.subarray(position, position + size), paths.get(sha) || sha)
    position += size + 1
  }
}

console.log(`Privacy check: ${tracked.length} tracked files${history ? `, ${blobCount} history blobs` : ''}, ${identities.size} local identity values`)
console.log(`Local pairing values: ${pairingStatus}`)
if (findings.size === 0) {
  console.log('PASS — no personal identifiers or secret-like patterns found.')
  process.exit(0)
}
console.error(`FAIL — ${findings.size} finding(s). Do not publish this state.`)
for (const finding of [...findings.values()].slice(0, 80)) console.error(`  - [${finding.label}] ${finding.where}`)
if (findings.size > 80) console.error(`  ... ${findings.size - 80} more`)
process.exit(1)
