// Service worker for phone-remote browser notifications. It has no cache:
// pages still load from the authenticated HTTPS server and stay fresh.
self.addEventListener('install', () => { self.skipWaiting() })
self.addEventListener('activate', event => { event.waitUntil(self.clients.claim()) })

self.addEventListener('push', event => {
  let data = {}
  try {
    data = event.data ? event.data.json() : {}
  } catch {
    data = { body: event.data ? event.data.text() : '' }
  }
  const title = typeof data.title === 'string' && data.title ? data.title : 'DSH 手机遥控'
  const body = typeof data.body === 'string' ? data.body : ''
  const options = {
    body,
    icon: data.icon || '/icon-192.png',
    badge: data.badge || '/icon-192.png',
    data: { url: typeof data.url === 'string' ? data.url : '/' },
    ...(data.tag ? { tag: String(data.tag), renotify: true } : {}),
  }
  event.waitUntil(self.registration.showNotification(title, options))
})

self.addEventListener('notificationclick', event => {
  event.notification.close()
  let target = '/'
  try { target = new URL(event.notification.data?.url || '/', self.location.origin).href } catch {}
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    for (const client of windows) {
      if ('focus' in client) {
        await client.focus()
        if (client.url !== target && 'navigate' in client) {
          try { await client.navigate(target) } catch {}
        }
        return
      }
    }
    if (self.clients.openWindow) await self.clients.openWindow(target)
  })())
})
