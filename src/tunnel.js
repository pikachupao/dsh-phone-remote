// Optional public access through a Cloudflare quick tunnel.
// The binary is used from PATH when present; otherwise it is downloaded into
// the DSH home directory on first use (when autoDownloadTunnel is enabled).
import { execFile, spawn } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync, chmodSync, renameSync, rmSync, statSync } from 'node:fs'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import crypto from 'node:crypto'
import os from 'node:os'
import path from 'node:path'

const execFileAsync = promisify(execFile)

const ASSETS = {
  'darwin-arm64': 'cloudflared-darwin-arm64.tgz',
  'darwin-x64': 'cloudflared-darwin-amd64.tgz',
  'linux-x64': 'cloudflared-linux-amd64',
  'linux-arm64': 'cloudflared-linux-arm64',
  'win32-x64': 'cloudflared-windows-amd64.exe',
  'win32-arm64': 'cloudflared-windows-arm64.exe',
}

function binaryName() {
  return process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared'
}

function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

function sanitizeLine(line) {
  return String(line)
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
    .trim()
}

function quickTunnelUrl(text) {
  const matches = String(text).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/gi) ?? []
  return matches.find(url => !/^https:\/\/(api|www)\./i.test(url)) ?? null
}

export class CloudflareTunnel {
  /**
   * @param {object} options
   * @param {string} options.target  Local URL cloudflared should publish.
   * @param {object} options.config  Plugin config.
   * @param {(line: string) => void} [options.log]
   */
  constructor({ target, config, log = () => {} }) {
    this.target = target
    this.config = config ?? {}
    this.log = log
    this.child = null
    this.abort = null
    this.startPromise = null
    this.epoch = 0
    this.lastLines = []
    this.state = { status: 'off', url: null, message: '', logs: [] }
  }

  snapshot() {
    return {
      status: this.state.status,
      url: this.state.url,
      message: this.state.message,
      logs: [...this.state.logs],
    }
  }

  _set(status, message = '', url = null) {
    this.state = { status, url, message, logs: [...this.state.logs] }
  }

  _remember(line, { persist = true } = {}) {
    const clean = sanitizeLine(line)
    if (!clean) return
    this.lastLines.push(clean)
    if (this.lastLines.length > 60) this.lastLines.shift()
    if (persist) {
      this.state.logs.push(clean.slice(0, 400))
      if (this.state.logs.length > 30) this.state.logs.shift()
    }
  }

  _binDir() {
    return path.join(dshHome(), 'phone-remote', 'bin')
  }

  _binPath() {
    return path.join(this._binDir(), binaryName())
  }

  findBinary() {
    const candidates = []
    const configured = typeof this.config.tunnelBinary === 'string' ? this.config.tunnelBinary.trim() : ''
    if (configured) candidates.push(configured)
    candidates.push(this._binPath())
    const pathDirs = String(process.env.PATH ?? '').split(path.delimiter)
    for (const dir of pathDirs) {
      if (dir) candidates.push(path.join(dir, binaryName()))
    }
    for (const candidate of candidates) {
      try {
        const stat = statSync(candidate)
        if (stat.isFile()) return candidate
      } catch {}
    }
    return null
  }

  async _downloadBinary() {
    const asset = ASSETS[`${process.platform}-${process.arch}`]
    if (!asset) {
      throw new Error(`当前平台不支持自动下载 cloudflared：${process.platform}-${process.arch}`)
    }
    const url = `https://github.com/cloudflare/cloudflared/releases/latest/download/${asset}`
    const binDir = this._binDir()
    const dest = this._binPath()
    mkdirSync(binDir, { recursive: true, mode: 0o700 })
    if (existsSync(dest)) return dest

    const token = crypto.randomBytes(6).toString('hex')
    const tmp = path.join(binDir, `.download-${token}`)
    let response
    try {
      const signal = this.abort?.signal
        ? AbortSignal.any([this.abort.signal, AbortSignal.timeout(180_000)])
        : AbortSignal.timeout(180_000)
      response = await fetch(url, {
        redirect: 'follow',
        headers: { 'user-agent': 'dsh-phone-remote/0.1.0' },
        signal,
      })
    } catch (error) {
      throw new Error(`下载 cloudflared 失败：${error?.message ?? error}`)
    }
    if (!response.ok || !response.body) {
      throw new Error(`下载 cloudflared 失败：HTTP ${response.status}`)
    }
    try {
      await pipeline(Readable.fromWeb(response.body), createWriteStream(tmp))
      if (asset.endsWith('.tgz')) {
        const extractDir = path.join(binDir, `.extract-${token}`)
        mkdirSync(extractDir, { recursive: true, mode: 0o700 })
        try {
          await execFileAsync('tar', ['-xzf', tmp, '-C', extractDir], { timeout: 60_000 })
          const extracted = path.join(extractDir, binaryName())
          if (!existsSync(extracted)) throw new Error('压缩包内没有 cloudflared')
          renameSync(extracted, dest)
        } finally {
          try { rmSync(extractDir, { recursive: true, force: true }) } catch {}
        }
      } else {
        renameSync(tmp, dest)
      }
      chmodSync(dest, 0o755)
      this.log(`已下载 cloudflared：${dest}`)
      return dest
    } catch (error) {
      if (error?.name === 'AbortError') throw new Error('已取消下载 cloudflared')
      throw error
    } finally {
      try { rmSync(tmp, { force: true }) } catch {}
    }
  }

  /**
   * Start a quick tunnel. Repeated calls while starting/running share one attempt.
   * Resolves with a status snapshot after the public URL is known.
   */
  start() {
    if (this.state.status === 'running' && this.child) return Promise.resolve(this.snapshot())
    if (this.startPromise) return this.startPromise
    if (this.config.tunnel === 'off') {
      return Promise.reject(new Error('公网隧道已在插件配置中关闭（tunnel: off）'))
    }
    this.startPromise = this._start()
      .catch(error => {
        if (this.state.status !== 'off') {
          this._set('error', sanitizeLine(error?.message ?? error))
        }
        this.log(`公网隧道启动失败：${error?.message ?? error}`)
        throw error
      })
      .finally(() => { this.startPromise = null })
    return this.startPromise
  }

  async _start() {
    const epoch = ++this.epoch
    this.abort = new AbortController()
    this.lastLines = []
    this._set('preparing', '正在准备 cloudflared…')
    this.state.logs = []
    let binary = this.findBinary()
    if (!binary) {
      if (this.config.autoDownloadTunnel === false) {
        throw new Error('未找到 cloudflared。请先安装 cloudflared，或把 autoDownloadTunnel 设为 true')
      }
      this._set('preparing', '首次使用：正在下载 cloudflared（约 40 MB）…')
      binary = await this._downloadBinary()
    }
    if (epoch !== this.epoch) throw new Error('公网隧道启动已取消')
    this._set('starting', '正在连接 Cloudflare 边缘节点…')

    // Do not pin --protocol: QUIC works on most networks and cloudflared
    // falls back to HTTP/2 when UDP is unavailable. Pinning HTTP/2 broke
    // networks where outbound TCP 7844 is blocked.
    const args = ['tunnel', '--url', this.target, '--no-autoupdate']
    let child
    try {
      child = spawn(binary, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, NO_COLOR: '1' },
      })
    } catch (error) {
      throw new Error(`无法启动 cloudflared：${error?.message ?? error}`)
    }
    this.child = child

    return await new Promise((resolve, reject) => {
      let settled = false
      let sawUrl = null
      let sawRegistered = false
      let tail = ''
      let registrationTimer = null
      const timer = setTimeout(() => {
        fail(new Error('cloudflared 在 150 秒内没有完成公网隧道就绪检查'))
      }, 150_000)

      const cleanup = () => {
        clearTimeout(timer)
        if (registrationTimer) clearTimeout(registrationTimer)
        child.removeListener('exit', onExit)
        child.removeListener('error', onError)
      }

      const fail = error => {
        if (settled) return
        settled = true
        cleanup()
        if (this.child === child) this.child = null
        try { child.kill('SIGTERM') } catch {}
        reject(error)
      }

      const finishOk = url => {
        if (settled) return
        settled = true
        cleanup()
        this._set('running', '', url)
        this.log(`公网隧道已就绪：${url}`)
        resolve(this.snapshot())
      }

      const onData = chunk => {
        const text = chunk.toString('utf8')
        tail += text
        if (tail.length > 16_000) tail = tail.slice(-16_000)
        const lines = text.split(/\r?\n/)
        for (const line of lines) {
          if (!line.trim()) continue
          this._remember(line)
        }
        if (/registered tunnel connection/i.test(tail)) sawRegistered = true
        const url = quickTunnelUrl(tail)
        if (url && !sawUrl) {
          sawUrl = url
          this.lastLines = []
          this._set('starting', '正在等待公网地址生效…')
          registrationTimer = setTimeout(() => {
            fail(new Error('公网地址已分配，但 cloudflared 未在 45 秒内注册隧道连接'))
          }, 45_000)
          registrationTimer.unref?.()
        }
        if (sawUrl && sawRegistered) finishOk(sawUrl)
      }
      child.stdout?.on('data', onData)
      child.stderr?.on('data', onData)

      const onExit = (code, signal) => {
        if (this.child === child) this.child = null
        if (!settled) {
          settled = true
          cleanup()
          const detail = this.lastLines.slice(-4).join(' | ')
          reject(new Error(`cloudflared 提前退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）${detail ? `：${detail}` : ''}`))
        } else if (this.state.status === 'running') {
          this._set('error', '公网隧道进程已退出')
          this.log('cloudflared 进程退出')
        }
      }
      const onError = error => {
        if (!settled) {
          settled = true
          cleanup()
          this.child = null
          reject(new Error(`无法启动 cloudflared：${error?.message ?? error}`))
        }
      }
      child.on('exit', onExit)
      child.on('error', onError)
    })
  }

  async stop() {
    this.epoch += 1
    try { this.abort?.abort() } catch {}
    const child = this.child
    this.child = null
    if (!child) {
      if (this.state.status !== 'off') this._set('off')
      return this.snapshot()
    }
    this._set('off', '已关闭公网访问')
    await new Promise(resolve => {
      let done = false
      let killTimer = null
      const finish = () => {
        if (done) return
        done = true
        if (killTimer) clearTimeout(killTimer)
        resolve()
      }
      child.once('exit', finish)
      try {
        child.kill('SIGTERM')
      } catch {
        finish()
        return
      }
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch {}
        finish()
      }, 3000)
      killTimer.unref?.()
    })
    return this.snapshot()
  }
}
