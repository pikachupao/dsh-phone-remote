// Pairing-center client. This page and its API are served only to direct local
// requests; public tunneled requests get 404 and can never read the access key.

const $ = selector => document.querySelector(selector)

const state = {
  pairing: null,
  selectedLan: 0,
  revealKey: false,
  actionPending: false,
  pollTimer: null,
  previousTunnelStatus: null,
  toastTimer: null,
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
  ))
}

function showToast(message, ms = 2400) {
  const toast = $('#toast')
  if (state.toastTimer) clearTimeout(state.toastTimer)
  toast.textContent = message
  toast.hidden = false
  state.toastTimer = setTimeout(() => {
    toast.hidden = true
    state.toastTimer = null
  }, ms)
}

async function localApi(path, { method = 'GET', body } = {}) {
  const headers = { 'X-Phone-Remote': '1' }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  let response
  try {
    response = await fetch(`/api${path}`, {
      method,
      headers,
      credentials: 'same-origin',
      cache: 'no-store',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
  } catch {
    throw new Error('连接不上本机的手机遥控服务')
  }
  let data = null
  try { data = await response.json() } catch {}
  if (!response.ok) {
    throw new Error(data?.error?.message ?? `请求失败（${response.status}）`)
  }
  return data
}

async function loadPairing() {
  let data
  try {
    data = await localApi('/local/pairing')
  } catch (error) {
    $('#pLoadError').hidden = false
    $('#pLoadError').textContent = error.message || '读取配对信息失败'
    $('#pDeviceStatus').textContent = '服务暂时不可用'
    $('#pDeviceDot').style.background = 'var(--danger)'
    $('#pDeviceDot').style.boxShadow = '0 0 0 4px var(--danger-soft)'
    return
  }
  $('#pLoadError').hidden = true
  const previous = state.previousTunnelStatus
  state.pairing = data
  const next = data.tunnel?.status
  if (previous && previous !== next) {
    if (next === 'running') showToast('公网隧道已开启')
    else if (next === 'error') showToast(data.tunnel?.message || '公网隧道启动失败')
  }
  state.previousTunnelStatus = next
  if (data.lan?.length) state.selectedLan = Math.min(state.selectedLan, data.lan.length - 1)
  else state.selectedLan = 0
  render()
  scheduleTunnelPoll()
}

function scheduleTunnelPoll() {
  if (state.pollTimer) {
    clearTimeout(state.pollTimer)
    state.pollTimer = null
  }
  const status = state.pairing?.tunnel?.status
  if (status === 'preparing' || status === 'starting') {
    state.pollTimer = setTimeout(() => { void loadPairing() }, 1200)
  }
}

function render() {
  const data = state.pairing
  if (!data) return
  $('#pDeviceName').textContent = data.device || '这台电脑'
  $('#pDeviceStatus').textContent = `配对服务在线 · 端口 ${data.port} · ${data.protocol === 'https:' ? 'HTTPS' : 'HTTP'}`
  renderLan(data)
  renderPublic(data)
  renderCustom(data)
  renderKey(data)
}

function renderLan(data) {
  const body = $('#pLanBody')
  const badge = $('#pLanBadge')
  const lan = Array.isArray(data.lan) ? data.lan : []
  if (lan.length === 0) {
    badge.textContent = '仅本机'
    badge.className = 'p-tag warn'
    body.innerHTML = '<div class="p-empty">当前手机端服务只监听本机回环地址，手机无法通过局域网访问。<br>把插件配置中的 <strong>host</strong> 改为 <strong>::</strong>（同时支持 IPv4/IPv6）或电脑的局域网 IP，然后重新加载插件。</div>'
    return
  }
  const index = Math.min(Math.max(0, state.selectedLan), lan.length - 1)
  const item = lan[index]
  badge.textContent = item.public ? 'IPv6 公网' : item.family === 'IPv6' ? 'IPv6' : '局域网'
  badge.className = 'p-tag ok'
  let picker = ''
  if (lan.length > 1) {
    picker = `
      <div class="p-url-picker">
        <label for="pLanSelect">选择网络地址（IPv6 公网可从外网访问；局域网需同一 Wi-Fi）</label>
        <select id="pLanSelect" class="p-select">
          ${lan.map((entry, i) => `<option value="${i}"${i === index ? ' selected' : ''}>${entry.public ? '[IPv6 公网] ' : entry.family === 'IPv6' ? '[IPv6] ' : '[IPv4] '}${esc(entry.address)}${entry.name ? ` · ${esc(entry.name)}` : ''}</option>`).join('')}
        </select>
      </div>
    `
  }
  body.innerHTML = `
    ${picker}
    <div class="p-pair-stack">
      <div class="p-qr-wrap">${item.qr}</div>
      <div class="p-link-box">${esc(item.base)}</div>
      <div class="p-card-actions">
        <button class="primary-btn" type="button" data-action="copy-lan">复制配对链接</button>
      </div>
      <div class="p-hint">${item.public ? 'IPv6 公网直连 · 自签名 HTTPS，首次打开需在手机上确认证书；请确认手机网络支持 IPv6。' : '局域网直连 · 手机和电脑需在同一个 Wi-Fi。'}链接含密钥，等同完全控制此电脑；请勿转发。</div>
    </div>
  `
}

function tunnelLogs(logs) {
  if (!Array.isArray(logs) || logs.length === 0) return ''
  const text = logs.slice(-4).join('\n')
  return `<pre class="p-logs">${esc(text)}</pre>`
}

function renderPublic(data) {
  const body = $('#pPublicBody')
  const badge = $('#pTunnelBadge')
  const card = $('#pPublicCard')
  const tunnel = data.tunnel || { status: 'off', logs: [] }
  if (!data.tunnelEnabled) {
    if (card) card.hidden = true
    badge.textContent = '已关闭'
    badge.className = 'p-tag warn'
    body.innerHTML = '<div class="p-empty">当前使用 IPv6 直连，未启用 Cloudflare 隧道。</div>'
    return
  }
  if (card) card.hidden = false
  if (tunnel.status === 'running' && tunnel.url) {
    badge.textContent = '已开启'
    badge.className = 'p-tag ok'
    body.innerHTML = `
      <div class="p-tunnel-stack">
        <div class="p-pair-stack">
          <div class="p-qr-wrap">${tunnel.qr || ''}</div>
          <div class="p-link-box">${esc(tunnel.url)}</div>
          <div class="p-card-actions">
            <button class="primary-btn" type="button" data-action="copy-public">复制公网配对链接</button>
            <button class="secondary-btn" type="button" data-action="tunnel-stop"${state.actionPending ? ' disabled' : ''}>关闭公网访问</button>
          </div>
          <div class="p-hint">流量经 Cloudflare 转发，Cloudflare 能看到会话内容；每次开启地址可能变化，不使用时请关闭。</div>
        </div>
      </div>
    `
    return
  }
  if (tunnel.status === 'preparing' || tunnel.status === 'starting') {
    badge.textContent = tunnel.status === 'preparing' ? '准备中' : '连接中'
    badge.className = 'p-tag busy'
    body.innerHTML = `
      <div class="p-tunnel-stack">
        <div class="p-tunnel-state">
          <span class="p-spinner" aria-hidden="true"></span>
          <span>${esc(tunnel.message || (tunnel.status === 'preparing' ? '正在准备 cloudflared…' : '正在连接 Cloudflare 边缘节点…'))}</span>
        </div>
        ${tunnelLogs(tunnel.logs)}
        <div class="p-card-actions">
          <button class="secondary-btn" type="button" data-action="tunnel-stop"${state.actionPending ? ' disabled' : ''}>停止</button>
        </div>
      </div>
    `
    return
  }
  if (tunnel.status === 'error') {
    badge.textContent = '失败'
    badge.className = 'p-tag err'
    body.innerHTML = `
      <div class="p-tunnel-stack">
        <div class="p-tunnel-state is-error">
          <span>${esc(tunnel.message || '公网隧道启动失败')}</span>
        </div>
        ${tunnelLogs(tunnel.logs)}
        <div class="p-card-actions">
          <button class="primary-btn" type="button" data-action="tunnel-start"${state.actionPending ? ' disabled' : ''}>重试</button>
        </div>
        <div class="p-hint">首次使用需联网下载 cloudflared，下载后约 40 MB；如果网络无法访问 GitHub，请先手动安装 cloudflared。</div>
      </div>
    `
    return
  }
  badge.textContent = '未开启'
  badge.className = 'p-tag'
  body.innerHTML = `
    <div class="p-tunnel-stack">
      <div class="p-tunnel-state">
        <span>公网隧道当前关闭。手机目前只能通过局域网访问这台电脑。</span>
      </div>
      <div class="p-card-actions">
        <button class="primary-btn" type="button" data-action="tunnel-start"${state.actionPending ? ' disabled' : ''}>开启公网访问</button>
      </div>
      <div class="p-hint">开启后获得 HTTPS 公网地址，流量经 Cloudflare 转发，Cloudflare 能看到会话内容；首次使用会下载约 40 MB 的 cloudflared。</div>
    </div>
  `
}

function renderCustom(data) {
  const card = $('#pCustomCard')
  const body = $('#pCustomBody')
  if (!data.customPublic) {
    card.hidden = true
    body.innerHTML = ''
    return
  }
  card.hidden = false
  body.innerHTML = `
    <div class="p-pair-stack">
      <div class="p-qr-wrap">${data.customPublic.qr || ''}</div>
      <div class="p-link-box">${esc(data.customPublic.base)}</div>
      <div class="p-card-actions">
        <button class="primary-btn" type="button" data-action="copy-custom">复制配对链接</button>
      </div>
      <div class="p-hint">链接含密钥，等同完全控制此电脑；请勿转发</div>
    </div>
  `
}

function renderKey(data) {
  const keyText = $('#pKeyText')
  const reveal = $('#pRevealBtn')
  if (!data.accessKey) return
  if (state.revealKey) {
    keyText.textContent = data.accessKey
    reveal.textContent = '隐藏'
  } else {
    keyText.textContent = '•'.repeat(Math.min(42, Math.max(24, data.accessKey.length)))
    reveal.textContent = '显示'
  }
}

function legacyCopy(text) {
  let area = null
  try {
    area = document.createElement('textarea')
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
    document.body.appendChild(area)
    area.focus({ preventScroll: true })
    area.select()
    area.setSelectionRange(0, area.value.length)
    return Boolean(document.execCommand('copy'))
  } catch {
    return false
  } finally {
    try { area?.remove() } catch {}
  }
}

function openCopyDialog(text) {
  const dialog = $('#pCopyDialog')
  const backdrop = $('#pCopyBackdrop')
  const area = $('#pCopyText')
  if (!dialog || !backdrop || !area) return
  area.value = text
  backdrop.hidden = false
  dialog.hidden = false
  setTimeout(() => {
    try {
      area.focus({ preventScroll: true })
      area.select()
      area.setSelectionRange(0, area.value.length)
      area.scrollTop = 0
    } catch {}
  }, 30)
}

function closeCopyDialog() {
  const dialog = $('#pCopyDialog')
  const backdrop = $('#pCopyBackdrop')
  if (dialog) dialog.hidden = true
  if (backdrop) backdrop.hidden = true
}

async function copyText(text, okMessage) {
  if (!text) return
  let copied = false
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      copied = true
    }
  } catch {
    copied = false
  }
  if (!copied) copied = legacyCopy(text)
  if (copied) {
    showToast(okMessage || '已复制')
    return
  }
  // Some browsers (or locked-down webviews) refuse both programmatic copy
  // paths. Never dead-end: show the full link in a selectable textarea.
  openCopyDialog(text)
}

async function copyByAction(action) {
  const data = state.pairing
  if (!data) return
  if (action === 'copy-lan') {
    const item = data.lan?.[state.selectedLan]
    if (item) await copyText(item.link, '已复制（含密钥，请勿转发）')
  } else if (action === 'copy-public') {
    if (data.tunnel?.link) await copyText(data.tunnel.link, '已复制公网链接（含密钥，流量经 Cloudflare）')
  } else if (action === 'copy-custom') {
    if (data.customPublic?.link) await copyText(data.customPublic.link, '已复制（含密钥，请勿转发）')
  }
}

async function startTunnel() {
  if (state.actionPending) return
  state.actionPending = true
  render()
  try {
    await localApi('/local/tunnel/start', { method: 'POST', body: {} })
    await loadPairing()
  } catch (error) {
    showToast(error.message || '开启公网访问失败')
    await loadPairing()
  } finally {
    state.actionPending = false
    render()
  }
}

async function stopTunnel() {
  if (state.actionPending) return
  state.actionPending = true
  render()
  try {
    await localApi('/local/tunnel/stop', { method: 'POST', body: {} })
    await loadPairing()
  } catch (error) {
    showToast(error.message || '关闭公网访问失败')
  } finally {
    state.actionPending = false
    render()
  }
}

async function rotateKey() {
  const confirmed = window.confirm('轮换后，所有已经配对的手机都需要重新扫码。确定继续吗？')
  if (!confirmed) return
  try {
    await localApi('/local/rotate', { method: 'POST', body: {} })
    state.revealKey = false
    await loadPairing()
    showToast('配对密钥已轮换，旧手机已全部失效')
  } catch (error) {
    showToast(error.message || '轮换密钥失败')
  }
}

function attachEvents() {
  document.addEventListener('click', event => {
    const target = event.target.closest('[data-action]')
    if (!target) return
    const action = target.dataset.action
    if (action.startsWith('copy-')) {
      void copyByAction(action)
    } else if (action === 'tunnel-start') {
      void startTunnel()
    } else if (action === 'tunnel-stop') {
      void stopTunnel()
    }
  })
  document.addEventListener('change', event => {
    if (event.target && event.target.id === 'pLanSelect') {
      state.selectedLan = Number(event.target.value) || 0
      render()
    }
  })
  $('#pRevealBtn').addEventListener('click', () => {
    state.revealKey = !state.revealKey
    if (state.pairing) renderKey(state.pairing)
  })
  $('#pCopyKeyBtn').addEventListener('click', () => {
    if (state.pairing?.accessKey) void copyText(state.pairing.accessKey, '密钥已复制（请勿转发）')
  })
  $('#pRotateBtn').addEventListener('click', () => { void rotateKey() })
  $('#pCopyCloseBtn').addEventListener('click', closeCopyDialog)
  $('#pCopyBackdrop').addEventListener('click', closeCopyDialog)
  $('#pCopySelectBtn').addEventListener('click', () => {
    const area = $('#pCopyText')
    if (!area) return
    area.focus({ preventScroll: true })
    area.select()
    area.setSelectionRange(0, area.value.length)
  })
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') closeCopyDialog()
  })
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void loadPairing()
  })
  window.addEventListener('focus', () => { void loadPairing() })
}

attachEvents()
void loadPairing()
