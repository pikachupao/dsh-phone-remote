// Optional browser Web Push notifications for the phone remote.
// VAPID keys and browser subscriptions are local secrets under the DSH home
// directory; they never enter the repository or any API response except the
// VAPID public key needed for subscribing.
import fs from 'node:fs'
import path from 'node:path'
import * as webpush from 'web-push'

const VAPID_SUBJECT = 'mailto:contributors@dsh-phone-remote.invalid'
const MAX_SUBSCRIPTIONS = 20

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error ?? 'unknown error')
}

function cleanSubscription(value) {
  if (!value || typeof value !== 'object') return null
  const endpoint = typeof value.endpoint === 'string' ? value.endpoint.trim() : ''
  const p256dh = typeof value.keys?.p256dh === 'string' ? value.keys.p256dh.trim() : ''
  const auth = typeof value.keys?.auth === 'string' ? value.keys.auth.trim() : ''
  if (!/^https?:\/\//i.test(endpoint) || endpoint.length > 2048 || !p256dh || !auth) return null
  return {
    endpoint,
    ...(value.expirationTime === null || Number.isFinite(Number(value.expirationTime))
      ? { expirationTime: value.expirationTime === null ? null : Number(value.expirationTime) }
      : {}),
    keys: { p256dh: p256dh.slice(0, 512), auth: auth.slice(0, 256) },
  }
}

export class PushNotifier {
  constructor({ dataDir, log = () => {}, sendNotification = null }) {
    this.dataDir = dataDir
    this.log = log
    this.vapidFile = path.join(dataDir, 'vapid.json')
    this.subscriptionsFile = path.join(dataDir, 'push-subscriptions.json')
    this.subscriptions = new Map()
    this.publicKey = null
    this.privateKey = null
    this.ready = false
    this.sendNotification = sendNotification || (async (subscription, payload, options) => webpush.sendNotification(subscription, payload, options))
  }

  init() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 })
      let keys = null
      try { keys = JSON.parse(fs.readFileSync(this.vapidFile, 'utf8')) } catch {}
      if (!keys || typeof keys.publicKey !== 'string' || typeof keys.privateKey !== 'string' || !keys.publicKey || !keys.privateKey) {
        keys = webpush.generateVAPIDKeys()
        this._writeSecret(this.vapidFile, keys)
      }
      webpush.setVapidDetails(VAPID_SUBJECT, keys.publicKey, keys.privateKey)
      this.publicKey = keys.publicKey
      this.privateKey = keys.privateKey
      this._loadSubscriptions()
      this.ready = true
      return true
    } catch (error) {
      this.ready = false
      this.log(`初始化浏览器推送失败（不影响手机遥控本身）：${errorMessage(error)}`)
      return false
    }
  }

  _writeSecret(file, value) {
    fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 })
    try { fs.chmodSync(file, 0o600) } catch {}
  }

  _loadSubscriptions() {
    let list = []
    try { list = JSON.parse(fs.readFileSync(this.subscriptionsFile, 'utf8')) } catch {}
    this.subscriptions = new Map()
    for (const item of Array.isArray(list) ? list : []) {
      const subscription = cleanSubscription(item?.subscription ?? item)
      if (!subscription) continue
      this.subscriptions.set(subscription.endpoint, {
        subscription,
        addedAt: Number(item?.addedAt) || Date.now(),
        lastSeenAt: Number(item?.lastSeenAt) || 0,
        userAgent: typeof item?.userAgent === 'string' ? item.userAgent.slice(0, 300) : '',
      })
    }
  }

  _save() {
    const list = [...this.subscriptions.values()]
    fs.writeFileSync(this.subscriptionsFile, JSON.stringify(list), { mode: 0o600 })
    try { fs.chmodSync(this.subscriptionsFile, 0o600) } catch {}
  }

  config() {
    return { enabled: Boolean(this.ready), publicKey: this.publicKey || '', subscriptions: this.subscriptions.size }
  }

  subscribe(value, meta = {}) {
    if (!this.ready) throw new Error('推送服务尚未就绪')
    const subscription = cleanSubscription(value)
    if (!subscription) throw new Error('无效的浏览器推送订阅')
    let entry = this.subscriptions.get(subscription.endpoint)
    if (!entry && this.subscriptions.size >= MAX_SUBSCRIPTIONS) {
      const oldest = [...this.subscriptions.entries()].sort((a, b) => (a[1].addedAt || 0) - (b[1].addedAt || 0))[0]
      if (oldest) this.subscriptions.delete(oldest[0])
    }
    entry = entry || { subscription, addedAt: Date.now(), lastSeenAt: 0, userAgent: '' }
    entry.subscription = subscription
    entry.lastSeenAt = Date.now()
    if (typeof meta.userAgent === 'string') entry.userAgent = meta.userAgent.slice(0, 300)
    this.subscriptions.set(subscription.endpoint, entry)
    this._save()
    return this.subscriptions.size
  }

  unsubscribe(endpoint) {
    if (typeof endpoint !== 'string' || !endpoint) return false
    const removed = this.subscriptions.delete(endpoint)
    if (removed) this._save()
    return removed
  }

  clear() {
    if (this.subscriptions.size === 0) return
    this.subscriptions.clear()
    try { this._save() } catch {}
  }

  async send(payload) {
    if (!this.ready || this.subscriptions.size === 0) return { sent: 0, failed: 0, removed: 0 }
    const text = JSON.stringify(payload)
    let sent = 0
    let failed = 0
    let removed = 0
    await Promise.all([...this.subscriptions.entries()].map(async ([endpoint, entry]) => {
      try {
        await this.sendNotification(entry.subscription, text, { TTL: 600, urgency: 'normal' })
        sent += 1
        entry.lastSeenAt = Date.now()
      } catch (error) {
        failed += 1
        const status = Number(error?.statusCode) || 0
        if (status === 404 || status === 410) {
          this.subscriptions.delete(endpoint)
          removed += 1
        } else {
          this.log(`推送发送失败（HTTP ${status || '?'}）：${errorMessage(error)}`)
        }
      }
    }))
    if (removed > 0) { try { this._save() } catch {} }
    return { sent, failed, removed }
  }

  async sendTest() {
    return this.send({
      title: '手机遥控通知已开启',
      body: '有新的问题、审批或回复完成时，会在这里提醒你。',
      tag: 'dsh-phone-remote-test',
      url: '/',
      icon: '/icon-192.png',
    })
  }
}
