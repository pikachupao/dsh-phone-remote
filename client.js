/**
 * dsh-phone-remote — desktop sidebar pairing panel (browser half).
 *
 * Registers a native DSH main panel and its sidebar entry. The panel reads
 * pairing data from the Host plugin's authenticated, same-origin Web routes
 * (`/phone-remote/pairing`, `/phone-remote/rotate`); no separate pair web page
 * is required. Credentials, addresses and QR code images stay in page memory.
 */
window.__ModuleLoader__.load({
  id: 'dsh-phone-remote',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const NS = 'phone-remote'
    const PANEL_ID = 'phone-remote'

    const STRINGS = {
      zh: {
        nav: '手机遥控',
        eyebrow: 'PHONE REMOTE',
        title: '手机遥控',
        intro: '用手机继续使用这台电脑上的 DeepSeek Harness。',
        refresh: '刷新',
        refreshing: '读取中…',
        serviceOnline: '服务在线',
        loading: '正在读取配对信息…',
        loadFailed: '读取配对信息失败',
        loginExpired: 'DSH 登录已过期，请刷新 DSH 页面后重试',
        retry: '重试',
        pairTitle: '配对手机',
        pairHint: '选择访问方式，然后用手机扫码。配对链接包含访问密钥，等同于完全控制这台电脑，请不要转发。',
        accessAddress: '访问地址',
        kindPublic: 'IPv6 公网',
        kindLan: '局域网 IPv4',
        kindIpv6: 'IPv6',
        kindCustom: '自定义公网入口',
        kindTunnel: 'Cloudflare 隧道',
        qrAlt: '手机配对二维码',
        linkLabel: '配对链接',
        copyLink: '复制配对链接',
        copiedLink: '已复制配对链接（请勿转发）',
        copyFailed: '复制失败，请手动选中链接复制',
        copyKeyFailed: '复制失败，密钥已显示，请手动选中复制',
        openFullPair: '打开完整配对页',
        certHint: '首次打开手机上的链接会提示自签名 HTTPS 证书不受信任，确认继续即可。',
        hintPublic: 'IPv6 公网直连。手机网络需支持 IPv6；首次打开会提示自签名 HTTPS 证书不受信任，确认继续即可。',
        hintLan: '局域网直连。手机和电脑需要在同一个 Wi-Fi；首次打开会提示自签名 HTTPS 证书不受信任，确认继续即可。',
        hintIpv6: 'IPv6 直连。首次打开会提示自签名 HTTPS 证书不受信任，确认继续即可。',
        hintCustom: '通过自定义公网地址访问（反向代理或自定义证书）。',
        hintTunnel: '通过 Cloudflare 隧道访问，地址可能变化；流量经 Cloudflare 转发。',
        tunnelNotRunning: 'Cloudflare 隧道已启用但尚未运行，可在完整配对页中开启。',
        noAddresses: '没有可用的手机访问地址。请检查插件配置中的 host 是否监听在 :: 或局域网地址。',
        keyTitle: '访问密钥',
        keyHint: '手机首次配对时使用；已经配对过的手机日常访问不需要重新输入。',
        show: '显示',
        hide: '隐藏',
        copyKey: '复制密钥',
        copiedKey: '已复制密钥（请勿转发）',
        rotate: '轮换密钥',
        rotateConfirm: '轮换后所有已配对的手机会立即掉线，需要重新扫码。确定继续？',
        confirmRotate: '确认轮换',
        cancel: '取消',
        rotating: '正在轮换…',
        rotated: '密钥已轮换，所有手机需要重新扫码',
        rotateFailed: '轮换密钥失败',
        footerPrefix: '手机遥控面板',
        localOnly: '配对信息只从本机读取',
      },
      en: {
        nav: 'Phone Remote',
        eyebrow: 'PHONE REMOTE',
        title: 'Phone Remote',
        intro: 'Continue using DeepSeek Harness on this computer from your phone.',
        refresh: 'Refresh',
        refreshing: 'Loading…',
        serviceOnline: 'Service online',
        loading: 'Loading pairing information…',
        loadFailed: 'Could not read pairing information',
        loginExpired: 'Your DSH login has expired. Refresh the DSH page and try again.',
        retry: 'Retry',
        pairTitle: 'Pair a phone',
        pairHint: 'Choose a connection method and scan the QR code with your phone. A pairing link contains the access key and grants full control of this computer; do not share it.',
        accessAddress: 'Address',
        kindPublic: 'Public IPv6',
        kindLan: 'LAN IPv4',
        kindIpv6: 'IPv6',
        kindCustom: 'Custom public URL',
        kindTunnel: 'Cloudflare tunnel',
        qrAlt: 'Phone pairing QR code',
        linkLabel: 'Pairing link',
        copyLink: 'Copy pairing link',
        copiedLink: 'Pairing link copied — do not share it',
        copyFailed: 'Copy failed. Select the link and copy it manually.',
        copyKeyFailed: 'Copy failed. The key is now shown; select and copy it manually.',
        openFullPair: 'Open full pairing page',
        certHint: 'The first visit on your phone warns about the self-signed HTTPS certificate. Continue to accept it.',
        hintPublic: 'Direct public IPv6. Your phone needs IPv6; the first visit warns about the self-signed HTTPS certificate. Continue to accept it.',
        hintLan: 'Direct LAN. Phone and computer must be on the same Wi-Fi; the first visit warns about the self-signed HTTPS certificate. Continue to accept it.',
        hintIpv6: 'Direct IPv6. The first visit warns about the self-signed HTTPS certificate. Continue to accept it.',
        hintCustom: 'Custom public URL (reverse proxy or your own certificate).',
        hintTunnel: 'Via a Cloudflare tunnel. The address can change and traffic passes through Cloudflare.',
        tunnelNotRunning: 'Cloudflare tunnel is enabled but not running. Start it from the full pairing page.',
        noAddresses: 'No phone-accessible address is available. Check that the plugin host is listening on :: or a LAN address.',
        keyTitle: 'Access key',
        keyHint: 'Used when pairing a phone for the first time. A phone that is already paired does not need it again.',
        show: 'Show',
        hide: 'Hide',
        copyKey: 'Copy key',
        copiedKey: 'Key copied — do not share it',
        rotate: 'Rotate key',
        rotateConfirm: 'Rotating signs out every paired phone immediately and requires scanning again. Continue?',
        confirmRotate: 'Confirm rotation',
        cancel: 'Cancel',
        rotating: 'Rotating…',
        rotated: 'Key rotated. Every phone must scan again.',
        rotateFailed: 'Could not rotate the key',
        footerPrefix: 'Phone Remote panel',
        localOnly: 'Pairing information is read locally',
      },
    }

    const CSS = `
.dsh-pr-root {
  width: 100%;
  height: 100%;
  min-height: 0;
  overflow-y: auto;
  box-sizing: border-box;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font: inherit;
}
.dsh-pr-shell {
  width: 100%;
  max-width: 960px;
  margin: 0 auto;
  padding: 28px 28px 56px;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.dsh-pr-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}
.dsh-pr-heading { min-width: 0; }
.dsh-pr-eyebrow {
  margin: 0 0 4px;
  color: var(--dsw-alias-brand-primary);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.12em;
}
.dsh-pr-title {
  margin: 0 0 6px;
  font-size: 26px;
  line-height: 1.2;
  font-weight: 650;
  letter-spacing: -0.02em;
}
.dsh-pr-intro {
  margin: 0;
  max-width: 640px;
  color: var(--dsw-alias-label-secondary);
  font-size: 13px;
  line-height: 1.55;
}
.dsh-pr-header-actions {
  flex: none;
  display: flex;
  align-items: center;
  gap: 10px;
}
.dsh-pr-status {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  white-space: nowrap;
}
.dsh-pr-status-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: var(--dsw-alias-state-success-primary);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-success-primary) 18%, transparent);
}
.dsh-pr-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 34px;
  padding: 7px 13px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 9px;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.25;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 0.14s ease, border-color 0.14s ease;
}
.dsh-pr-btn:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 9%, transparent);
  border-color: var(--dsw-alias-border-l2);
}
.dsh-pr-btn:focus-visible,
.dsh-pr-link:focus-visible,
.dsh-pr-select:focus-visible,
.dsh-pr-link-input:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 1px;
}
.dsh-pr-btn:disabled { opacity: 0.55; cursor: default; }
.dsh-pr-btn-primary {
  border-color: var(--dsw-alias-brand-primary);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 11%, transparent);
  color: var(--dsw-alias-brand-primary);
}
.dsh-pr-btn-danger {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 55%, var(--dsw-alias-border-l1));
  color: var(--dsw-alias-state-error-primary);
}
.dsh-pr-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 11px;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary);
  font-size: 12.5px;
  line-height: 1.5;
}
.dsh-pr-banner-error {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, var(--dsw-alias-border-l1));
  color: var(--dsw-alias-state-error-primary);
}
.dsh-pr-card {
  box-sizing: border-box;
  padding: 20px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 16px;
  background: var(--dsw-alias-bg-layer-1);
}
.dsh-pr-card h2 {
  margin: 0;
  font-size: 15px;
  font-weight: 650;
  line-height: 1.35;
}
.dsh-pr-card-head p {
  margin: 5px 0 0;
  color: var(--dsw-alias-label-secondary);
  font-size: 12.5px;
  line-height: 1.55;
}
.dsh-pr-pair-grid {
  display: grid;
  grid-template-columns: minmax(190px, 230px) minmax(0, 1fr);
  gap: 24px;
  align-items: start;
  margin-top: 18px;
}
.dsh-pr-qr {
  width: fit-content;
  max-width: 100%;
  padding: 10px;
  border-radius: 16px;
  background: #ffffff;
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.12);
  box-sizing: border-box;
}
.dsh-pr-qr img {
  display: block;
  width: 210px;
  max-width: 100%;
  height: auto;
  aspect-ratio: 1 / 1;
}
.dsh-pr-pair-controls { min-width: 0; }
.dsh-pr-address-static {
  padding: 8px 1px;
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.dsh-pr-label {
  display: block;
  margin: 0 0 6px;
  color: var(--dsw-alias-label-secondary);
  font-size: 11.5px;
  font-weight: 600;
}
.dsh-pr-select,
.dsh-pr-link-input {
  width: 100%;
  min-width: 0;
  box-sizing: border-box;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 10px;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 13px;
}
.dsh-pr-select { min-height: 38px; padding: 7px 10px; }
.dsh-pr-link-row {
  display: flex;
  align-items: stretch;
  gap: 8px;
  margin-top: 8px;
}
.dsh-pr-link-input {
  flex: 1;
  min-height: 36px;
  padding: 6px 9px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11.5px;
}
.dsh-pr-actions-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
  margin-top: 12px;
}
.dsh-pr-link {
  color: var(--dsw-alias-brand-primary);
  font-size: 12px;
  font-weight: 600;
  text-decoration: none;
  cursor: pointer;
}
.dsh-pr-link:hover { text-decoration: underline; }
.dsh-pr-hint {
  margin: 12px 0 0;
  color: var(--dsw-alias-label-secondary);
  font-size: 11.5px;
  line-height: 1.55;
}
.dsh-pr-notice {
  margin: 10px 0 0;
  padding: 8px 10px;
  border-radius: 9px;
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 9%, transparent);
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  line-height: 1.45;
}
.dsh-pr-key-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 14px;
}
.dsh-pr-key {
  min-width: 0;
  flex: 1 1 260px;
  padding: 8px 10px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 9px;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11.5px;
  overflow-wrap: anywhere;
  user-select: all;
}
.dsh-pr-confirm {
  margin-top: 14px;
  padding: 12px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 42%, var(--dsw-alias-border-l1));
  border-radius: 11px;
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 7%, transparent);
}
.dsh-pr-confirm p {
  margin: 0 0 10px;
  color: var(--dsw-alias-label-primary);
  font-size: 12.5px;
  line-height: 1.55;
}
.dsh-pr-foot {
  margin: 4px 2px 0;
  color: var(--dsw-alias-label-secondary);
  font-size: 11.5px;
  line-height: 1.5;
}
.dsh-pr-loading {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 180px;
  color: var(--dsw-alias-label-secondary);
  font-size: 13px;
}
.dsh-pr-sr {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
@media (max-width: 700px) {
  .dsh-pr-shell { padding: 20px 16px 40px; }
  .dsh-pr-header { flex-wrap: wrap; }
  .dsh-pr-header-actions { width: 100%; justify-content: space-between; }
  .dsh-pr-pair-grid { grid-template-columns: minmax(0, 1fr); gap: 16px; }
  .dsh-pr-qr { margin: 0 auto; }
  .dsh-pr-link-row { flex-wrap: wrap; }
  .dsh-pr-link-row .dsh-pr-btn { width: 100%; }
}
`

    async function requestJson(path, options) {
      let response
      try {
        response = await fetch(path, {
          cache: 'no-store',
          credentials: 'same-origin',
          ...options,
        })
      } catch {
        throw new Error('request failed')
      }
      let body = null
      try { body = await response.json() } catch {}
      if (!response.ok) {
        const detail = body && body.error && body.error.message
        const error = new Error(detail || `HTTP ${response.status}`)
        error.status = response.status
        throw error
      }
      return body
    }

    function qrSrc(svg) {
      if (!svg) return ''
      return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
    }

    function candidatesOf(data) {
      if (!data) return []
      const rows = []
      const seen = new Set()
      const add = row => {
        if (seen.has(row.key)) return
        seen.add(row.key)
        rows.push(row)
      }
      for (const item of Array.isArray(data.lan) ? data.lan : []) {
        if (!item || !item.address || !item.link) continue
        const kind = item.public ? 'public' : item.family === 'IPv4' ? 'lan' : 'ipv6'
        add({
          key: `lan:${item.address}`,
          kind,
          address: item.address,
          name: item.name || '',
          link: item.link,
          qr: item.qr || '',
          isPublic: Boolean(item.public),
        })
      }
      if (data.customPublic && data.customPublic.link) {
        add({
          key: 'custom',
          kind: 'custom',
          address: data.customPublic.base || '',
          name: '',
          link: data.customPublic.link,
          qr: data.customPublic.qr || '',
          isPublic: true,
        })
      }
      if (data.tunnel && data.tunnel.status === 'running' && data.tunnel.link) {
        add({
          key: 'tunnel',
          kind: 'tunnel',
          address: data.tunnel.url || '',
          name: '',
          link: data.tunnel.link,
          qr: data.tunnel.qr || '',
          isPublic: true,
        })
      }
      return rows
    }

    function kindLabel(kind, t) {
      if (kind === 'public') return t('kindPublic')
      if (kind === 'lan') return t('kindLan')
      if (kind === 'ipv6') return t('kindIpv6')
      if (kind === 'custom') return t('kindCustom')
      if (kind === 'tunnel') return t('kindTunnel')
      return kind
    }

    async function copyText(text, rootElement) {
      if (!text) return false
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(text)
          return true
        }
      } catch {}
      // Some Electron/webview contexts deny the async clipboard API. Fall
      // back to a temporary textarea inside this panel (never document.body)
      // so copying remains possible from the sidebar.
      try {
        const area = document.createElement('textarea')
        area.value = text
        area.setAttribute('readonly', '')
        area.setAttribute('aria-hidden', 'true')
        area.style.position = 'fixed'
        area.style.top = '0'
        area.style.left = '0'
        area.style.width = '1px'
        area.style.height = '1px'
        area.style.opacity = '0'
        area.style.fontSize = '16px'
        ;(rootElement || document.body).appendChild(area)
        area.focus({ preventScroll: true })
        area.select()
        area.setSelectionRange(0, area.value.length)
        const ok = document.execCommand('copy')
        area.remove()
        return Boolean(ok)
      } catch {
        return false
      }
    }

    function errorDetail(failure, t) {
      if (failure && failure.status === 401) return t('loginExpired')
      return failure && failure.message ? failure.message : String(failure)
    }

    function hintFor(kind, t) {
      if (kind === 'public') return t('hintPublic')
      if (kind === 'lan') return t('hintLan')
      if (kind === 'ipv6') return t('hintIpv6')
      if (kind === 'custom') return t('hintCustom')
      if (kind === 'tunnel') return t('hintTunnel')
      return t('certHint')
    }

    function PairingIcon({ size, active }) {
      const edge = Math.max(16, Math.round(Number(size) || 18))
      const color = active ? 'var(--dsw-alias-brand-primary)' : 'currentColor'
      return h('span', { style: { display: 'inline-block', width: edge, height: edge, color } },
        h('svg', {
          viewBox: '0 0 24 24', width: edge, height: edge, 'aria-hidden': 'true',
          fill: 'none', stroke: 'currentColor', strokeWidth: '1.8', strokeLinecap: 'round', strokeLinejoin: 'round',
        },
        h('rect', { x: '6.5', y: '2.5', width: '11', height: '19', rx: '2.7' }),
        h('path', { d: 'M10.5 5.2h3' }),
        h('path', { d: 'M9 9.7c1.8-1.5 4.2-1.5 6 0' }),
        h('path', { d: 'M8.7 12.2h6.6v4.2h-2.1l-1.2 1.45-1.2-1.45H8.7z' }),
        h('circle', { cx: '12', cy: '19.1', r: '0.65', fill: 'currentColor', stroke: 'none' })))
    }

    function PairingPanel({ t }) {
      const [data, setData] = useState(null)
      const [error, setError] = useState('')
      const [loading, setLoading] = useState(true)
      const [selectedKey, setSelectedKey] = useState('')
      const [showKey, setShowKey] = useState(false)
      const [notice, setNotice] = useState(null)
      const [confirmRotate, setConfirmRotate] = useState(false)
      const [busy, setBusy] = useState(false)
      const aliveRef = useRef(true)
      const rootRef = useRef(null)
      const loadSeqRef = useRef(0)

      const load = useCallback(async (silent) => {
        const seq = ++loadSeqRef.current
        if (!silent) setLoading(true)
        setError('')
        try {
          const next = await requestJson('/phone-remote/pairing')
          if (!aliveRef.current || seq !== loadSeqRef.current) return
          setData(next)
          setShowKey(false)
        } catch (failure) {
          if (!aliveRef.current || seq !== loadSeqRef.current) return
          setError(`${t('loadFailed')}: ${errorDetail(failure, t)}`)
        } finally {
          if (aliveRef.current && seq === loadSeqRef.current) setLoading(false)
        }
      }, [t])

      useEffect(() => {
        aliveRef.current = true
        void load(false)
        return () => { aliveRef.current = false }
      }, [load])

      const candidates = useMemo(() => candidatesOf(data), [data])
      const active = candidates.find(candidate => candidate.key === selectedKey)
        || candidates.find(candidate => candidate.isPublic)
        || candidates[0]
        || null

      const noticeLine = scope => notice && notice.scope === scope
        ? h('p', { key: `notice-${notice.id}`, className: 'dsh-pr-notice', role: 'status' }, notice.text)
        : null

      const copy = async (text, scope, okKey, failKey) => {
        const ok = await copyText(text, rootRef.current)
        if (!aliveRef.current) return
        if (!ok && failKey === 'copyKeyFailed') setShowKey(true)
        setNotice({ text: ok ? t(okKey) : t(failKey), scope, id: Date.now() + Math.random() })
      }

      const rotate = async () => {
        const previousKey = data && data.accessKey
        setBusy(true)
        setError('')
        try {
          // The rotate route returns the fresh pairing payload in the same
          // response, so a failed follow-up read can never leave an old QR
          // code on screen beside a success message.
          const result = await requestJson('/phone-remote/rotate', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-phone-remote': '1' },
            body: '{}',
          })
          if (!aliveRef.current) return
          if (!result || typeof result.accessKey !== 'string') throw new Error('invalid pairing response')
          loadSeqRef.current += 1
          setData(result)
          setLoading(false)
          setError('')
          setShowKey(false)
          setConfirmRotate(false)
          setNotice({ text: t('rotated'), scope: 'key', id: Date.now() + Math.random() })
        } catch (failure) {
          if (!aliveRef.current) return
          // The key may have rotated even if the response was lost. Compare
          // the current key before reporting a hard failure.
          try {
            const refreshed = await requestJson('/phone-remote/pairing')
            if (!aliveRef.current) return
            if (refreshed && previousKey && refreshed.accessKey && refreshed.accessKey !== previousKey) {
              loadSeqRef.current += 1
              setData(refreshed)
              setLoading(false)
              setError('')
              setShowKey(false)
              setConfirmRotate(false)
              setNotice({ text: t('rotated'), scope: 'key', id: Date.now() + Math.random() })
              return
            }
          } catch {}
          if (aliveRef.current) setError(`${t('rotateFailed')}: ${errorDetail(failure, t)}`)
        } finally {
          if (aliveRef.current) setBusy(false)
        }
      }

      const header = h('header', { key: 'header', className: 'dsh-pr-header' },
        h('div', { className: 'dsh-pr-heading' },
          h('p', { className: 'dsh-pr-eyebrow' }, t('eyebrow')),
          h('h1', { className: 'dsh-pr-title' }, t('title')),
          h('p', { className: 'dsh-pr-intro' }, t('intro'))),
        h('div', { className: 'dsh-pr-header-actions' },
          data && !error
            ? h('span', { className: 'dsh-pr-status' },
              h('span', { className: 'dsh-pr-status-dot', 'aria-hidden': 'true' }),
              t('serviceOnline'))
            : null,
          h('button', {
            className: 'dsh-pr-btn', type: 'button',
            onClick: () => { void load(false) }, disabled: loading || busy,
          }, loading ? t('refreshing') : t('refresh'))))

      const children = [h('style', { key: 'style' }, CSS), header]

      if (error) {
        children.push(h('div', { key: 'error', className: 'dsh-pr-banner dsh-pr-banner-error', role: 'alert' },
          h('span', null, error),
          h('button', {
            className: 'dsh-pr-btn', type: 'button',
            onClick: () => { void load(false) }, disabled: loading || busy,
          }, t('retry'))))
      }

      if (!data && loading) {
        children.push(h('div', { key: 'loading', className: 'dsh-pr-card dsh-pr-loading' }, t('loading')))
      } else if (data) {
        const pairingCard = h('section', { key: 'pairing', className: 'dsh-pr-card' },
          h('div', { className: 'dsh-pr-card-head' },
            h('h2', null, t('pairTitle')),
            h('p', null, t('pairHint'))),
          candidates.length === 0
            ? h('p', { className: 'dsh-pr-hint', role: 'status' }, t('noAddresses'))
            : h('div', { className: 'dsh-pr-pair-grid' },
              h('div', { className: 'dsh-pr-qr' },
                h('img', { src: qrSrc(active.qr), alt: t('qrAlt'), width: 210, height: 210 })),
              h('div', { className: 'dsh-pr-pair-controls' },
                h('label', { className: 'dsh-pr-label', htmlFor: 'dsh-pr-address' }, t('accessAddress')),
                candidates.length > 1
                  ? h('select', {
                    id: 'dsh-pr-address', className: 'dsh-pr-select', value: active.key,
                    disabled: busy,
                    onChange: event => { setSelectedKey(event.target.value); setNotice(null) },
                  }, candidates.map(candidate => h('option', { key: candidate.key, value: candidate.key },
                    `${kindLabel(candidate.kind, t)} · ${candidate.address}${candidate.name ? ` · ${candidate.name}` : ''}`)))
                  : h('div', { className: 'dsh-pr-address-static' },
                    `${kindLabel(active.kind, t)} · ${active.address}`),
                h('div', { className: 'dsh-pr-link-row' },
                  h('input', {
                    className: 'dsh-pr-link-input', readOnly: true, value: active.link,
                    'aria-label': t('linkLabel'), onFocus: event => { event.currentTarget.select() },
                  }),
                  h('button', {
                    className: 'dsh-pr-btn dsh-pr-btn-primary', type: 'button',
                    disabled: busy,
                    onClick: () => { void copy(active.link, 'pair', 'copiedLink', 'copyFailed') },
                  }, t('copyLink'))),
                h('div', { className: 'dsh-pr-actions-row' },
                  data.pairPageUrl
                    ? h('a', {
                      className: 'dsh-pr-link', href: data.pairPageUrl,
                      target: '_blank', rel: 'noopener noreferrer',
                    }, t('openFullPair'))
                    : null),
                h('p', { className: 'dsh-pr-hint' }, hintFor(active.kind, t)),
                data.tunnelEnabled && data.tunnel && data.tunnel.status !== 'running'
                  ? h('p', { className: 'dsh-pr-hint' },
                    `${t('tunnelNotRunning')}${data.tunnel.message ? ` ${data.tunnel.message}` : ''}`)
                  : null,
                noticeLine('pair'))))

        const keyCard = h('section', { key: 'key', className: 'dsh-pr-card' },
          h('div', { className: 'dsh-pr-card-head' },
            h('h2', null, t('keyTitle')),
            h('p', null, t('keyHint'))),
          h('div', { className: 'dsh-pr-key-row' },
            h('code', { className: 'dsh-pr-key' }, showKey ? data.accessKey : '•'.repeat(Math.min(48, Math.max(24, data.accessKey.length)))),
            h('button', {
              className: 'dsh-pr-btn', type: 'button', 'aria-pressed': showKey,
              disabled: busy, onClick: () => setShowKey(value => !value),
            }, showKey ? t('hide') : t('show')),
            h('button', {
              className: 'dsh-pr-btn', type: 'button', disabled: busy,
              onClick: () => { void copy(data.accessKey, 'key', 'copiedKey', 'copyKeyFailed') },
            }, t('copyKey'))),
          noticeLine('key'),
          confirmRotate
            ? h('div', {
              className: 'dsh-pr-confirm', role: 'group',
              'aria-labelledby': 'dsh-pr-rotate-confirm-text',
              onKeyDown: event => {
                if (event.key === 'Escape') { event.stopPropagation(); setConfirmRotate(false) }
              },
            },
              h('p', { id: 'dsh-pr-rotate-confirm-text' }, t('rotateConfirm')),
              h('div', { className: 'dsh-pr-actions-row', style: { marginTop: '0' } },
                h('button', {
                  className: 'dsh-pr-btn dsh-pr-btn-danger', type: 'button',
                  autoFocus: true,
                  onClick: () => { void rotate() }, disabled: busy,
                }, busy ? t('rotating') : t('confirmRotate')),
                h('button', {
                  className: 'dsh-pr-btn', type: 'button',
                  onClick: () => setConfirmRotate(false), disabled: busy,
                }, t('cancel'))))
            : h('div', { className: 'dsh-pr-actions-row' },
              h('button', {
                className: 'dsh-pr-btn', type: 'button', disabled: busy,
                onClick: () => { setNotice(null); setConfirmRotate(true) },
              }, t('rotate'))))
        children.push(pairingCard)
        children.push(keyCard)
        children.push(h('p', { key: 'foot', className: 'dsh-pr-foot' },
          `${t('footerPrefix')} · dsh-phone-remote v${data.version || ''} · ${t('localOnly')}`))
      }

      return h('div', { className: 'dsh-pr-root', ref: rootRef },
        h('div', { className: 'dsh-pr-shell' }, children))
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const locale = ctx.get ? ctx.get('locale') : ctx.locale
        if (locale) {
          ctx.effect(() => locale.register(NS, 'zh', STRINGS.zh), 'phone-remote: zh strings')
          ctx.effect(() => locale.register(NS, 'en', STRINGS.en), 'phone-remote: en strings')
        }
        const t = locale ? locale.bind(NS) : key => STRINGS.zh[key] || key
        const slots = ctx.get ? (ctx.get('slots') || ctx.slots) : ctx.slots
        if (!slots) return
        ctx.effect(() => slots.inject('sidebar.panellist', () => slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 26,
          label: () => t('nav'),
        }, props => h(PairingIcon, props || {}))), 'phone-remote: sidebar entry')
        ctx.effect(() => slots.inject('main', () => slots.register({
          name: 'main',
          key: PANEL_ID,
        }, () => h(PairingPanel, { t }))), 'phone-remote: sidebar panel')
      },
    }
  },
})
