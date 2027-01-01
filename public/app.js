// DSH phone remote — mobile web client.
// No framework and no inline scripts. All model/user text is escaped before it
// becomes markup; markdown rendering never trusts raw HTML.

const $ = (selector, root = document) => root.querySelector(selector)
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector))
const CLIENT_BUILD = new URL(import.meta.url).searchParams.get('v') || ''

class ApiError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ApiError'
    this.code = code
  }
}

const state = {
  auth: false,
  view: 'login',
  device: '',
  sessions: [],
  workspaces: [],
  presets: [],
  defaultCwd: '',
  current: null,
  submitting: false,
  images: [],
  files: [],
  mode: 'queue',
  refreshing: false,
  listTimer: null,
  toastTimer: null,
  listConnection: 'connecting',
  bootstrapLoaded: false,
  bootError: '',
  pendingQuestions: new Map(),
  pendingApprovals: new Map(),
  plugins: null,
  pluginsLoading: false,
  pluginsError: '',
  pluginsRequest: null,
  token: { data: null, loading: false, error: '', range: '30', request: null, seq: 0 },
  push: { initialized: false, supported: false, enabled: false, busy: false, permission: 'default', registration: null, publicKey: '', localOnly: false },
  chatInfoCollapsed: (() => { try { return localStorage.getItem('dsh-phone-remote-topinfo-collapsed') === '1' } catch { return false } })(),
}

const TOOL_LABELS = {
  bash: '运行命令',
  cmd: '运行命令',
  terminal: '终端',
  read: '读取文件',
  write: '写入文件',
  edit: '修改文件',
  glob: '查找文件',
  grep: '搜索内容',
  web_search: '联网搜索',
  web_fetch: '读取网页',
  skill: '加载技能',
  todo_write: '任务清单',
  subagent: '子代理',
  present: '交付文件',
  ask_user_question: '向你提问',
  workflow: '工作流',
}

const COMMAND_ALIASES = {
  目标: 'goal',
  计划: 'plan',
  反馈: 'feedback',
  压缩: 'compact',
  权限: 'permission',
  导出: 'export',
  模型: 'model',
}

const COMMAND_UI_NAMES = { goal: '目标', plan: '计划', feedback: '反馈', compact: '压缩', permission: '权限', export: '导出', model: '模型' }
const COMMAND_UI_DESCRIPTIONS = {
  model: '切换当前会话的模型与思考强度',
  goal: '为长任务设置或查看目标',
  plan: '进入或退出计划模式',
  feedback: '记录对本次会话的反馈',
  compact: '压缩较早的对话历史',
  permission: '切换权限预设（沙箱模式和审批策略）',
  export: '导出当前会话日志',
}
const LOCAL_MODEL_COMMAND = { name: 'model', description: '切换当前会话的模型与思考强度', input: { hint: '' }, local: true }

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
  ))
}

function basename(path) {
  const value = String(path ?? '').replace(/[\\/]+$/, '')
  if (!value) return ''
  const parts = value.split(/[\\/]/)
  return parts[parts.length - 1] || value
}

function shortId(id) {
  const value = String(id ?? '')
  if (value.startsWith('session-')) return value.slice(8, 14)
  return value.slice(0, 6)
}

function formatClock(ms) {
  if (!ms) return ''
  try {
    return new Date(ms).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  } catch {
    return ''
  }
}

function formatRelative(ms) {
  const time = Number(ms) || 0
  if (!time) return ''
  const diff = Date.now() - time
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`
  try {
    const date = new Date(time)
    const now = new Date()
    return date.getFullYear() === now.getFullYear()
      ? `${date.getMonth() + 1}/${date.getDate()}`
      : `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`
  } catch {
    return ''
  }
}

function debounce(callback, wait) {
  let timer = null
  return (...args) => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => { timer = null; callback(...args) }, wait)
  }
}

function showToast(message, ms = 2600) {
  const toast = $('#toast')
  if (state.toastTimer) clearTimeout(state.toastTimer)
  toast.textContent = message
  toast.hidden = false
  state.toastTimer = setTimeout(() => {
    toast.hidden = true
    state.toastTimer = null
  }, ms)
}

// ---------------------------------------------------------------------------
// API and auth
// ---------------------------------------------------------------------------

async function api(path, options = {}) {
  const method = options.method ?? 'GET'
  const headers = { 'X-Phone-Remote': '1' }
  if (options.body !== undefined) headers['Content-Type'] = 'application/json'
  let response
  try {
    response = await fetch(`/api${path}`, {
      method,
      headers,
      credentials: 'same-origin',
      cache: 'no-store',
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    })
  } catch {
    throw new ApiError('network', '连接不上电脑端，请检查网络和 DSH 是否在运行')
  }
  let data = null
  try { data = await response.json() } catch {}
  if (response.status === 401 && !options.skipAuthRedirect) {
    handleAuthLost()
  }
  if (!response.ok) {
    throw new ApiError(data?.error?.code ?? `http-${response.status}`, data?.error?.message ?? `请求失败（${response.status}）`)
  }
  return data
}

function extractPairingKey(input) {
  const raw = String(input ?? '').trim()
  if (!raw) return ''
  const match = raw.match(/[#?&]k=([^&\s]+)/)
  if (match) {
    try { return decodeURIComponent(match[1]) } catch { return match[1] }
  }
  return raw
}

function parseChatHash() {
  const hash = location.hash.startsWith('#') ? location.hash.slice(1) : location.hash
  if (!hash.startsWith('chat=')) return ''
  try { return decodeURIComponent(hash.slice(5)) } catch { return hash.slice(5) }
}

function clearPairHash() {
  const { pathname, search } = location
  history.replaceState(history.state, '', pathname + search)
}

async function submitLogin(event) {
  if (event) event.preventDefault()
  const input = $('#pairInput')
  const key = extractPairingKey(input.value)
  if (!key) {
    showLoginError('请输入配对链接或密钥')
    input.focus()
    return
  }
  const button = $('#loginBtn')
  const label = $('#loginBtnLabel')
  button.disabled = true
  label.textContent = '正在连接…'
  hideLoginError()
  try {
    await api('/auth/pair', { method: 'POST', body: { key }, skipAuthRedirect: true })
    input.value = ''
    await enterApp()
  } catch (error) {
    state.auth = false
    showLogin(error.message || '配对失败')
  } finally {
    button.disabled = false
    label.textContent = '连接 DSH'
  }
}

function showLoginError(message) {
  const el = $('#loginError')
  el.textContent = message
  el.hidden = false
}

function hideLoginError() {
  const el = $('#loginError')
  el.hidden = true
  el.textContent = ''
}

function showLogin(message = '') {
  state.auth = false
  state.current = null
  disconnectStream()
  closeSheets()
  showView('login')
  if (message) showLoginError(message)
  else if (state.bootError) showLoginError(state.bootError)
}

function handleAuthLost() {
  if (!state.auth) return
  state.auth = false
  state.current = null
  state.bootstrapLoaded = false
  state.sessions = []
  state.push.initialized = false
  state.push.enabled = false
  state.push.localOnly = false
  try { localStorage.removeItem('dsh-phone-remote-notify') } catch {}
  updateNotifyUi()
  disconnectStream()
  closeSheets()
  showView('login')
  showLoginError('登录已失效，请用电脑上的配对二维码重新扫码')
}

async function logout() {
  const confirmed = window.confirm('退出后，这台手机需要重新扫码才能连接。确定退出吗？')
  if (!confirmed) return
  try {
    const registration = state.push.registration || await navigator.serviceWorker.getRegistration().catch(() => null)
    const subscription = registration ? await registration.pushManager.getSubscription().catch(() => null) : null
    if (subscription) {
      try { await api('/push/unsubscribe', { method: 'POST', body: { endpoint: subscription.endpoint } }) } catch {}
      try { await subscription.unsubscribe() } catch {}
    }
  } catch {}
  state.push.initialized = false
  state.push.enabled = false
  state.push.localOnly = false
  try { localStorage.removeItem('dsh-phone-remote-notify') } catch {}
  updateNotifyUi()
  try {
    await api('/auth/logout', { method: 'POST', body: {} })
  } catch (error) {
    if (error instanceof ApiError && error.code === 'auth/required') {
      // Already logged out; continue clearing the local view.
    } else {
      showToast(error.message || '退出失败')
      return
    }
  }
  disconnectStream()
  closeSheets()
  state.auth = false
  state.current = null
  state.sessions = []
  state.bootstrapLoaded = false
  state.images = []
  state.files = []
  history.replaceState(null, '', location.pathname + location.search)
  showView('login')
  hideLoginError()
}

// ---------------------------------------------------------------------------
// Navigation
// ---------------------------------------------------------------------------

function showView(name) {
  const pluginsView = $('#pluginsView')
  if (pluginsView && !pluginsView.hidden) closePluginsView()
  const tokenView = $('#tokenView')
  if (tokenView && !tokenView.hidden) closeTokenView()
  state.view = name
  $('#loginView').hidden = name !== 'login'
  $('#listView').hidden = name !== 'list'
  $('#chatView').hidden = name !== 'chat'
  if (name === 'login') document.title = 'DSH 手机遥控'
  if (name === 'list') document.title = 'DSH 手机遥控'
}

function updateDocumentTitle() {
  if (state.view === 'chat' && state.current) {
    const title = chatTitleText(state.current)
    document.title = `${state.current.running ? '● ' : ''}${title} · DSH 遥控`
  } else if (state.view === 'list') {
    document.title = 'DSH 手机遥控'
  }
}

async function enterApp() {
  state.auth = true
  hideLoginError()
  void initPushNotifications()
  showView('list')
  setListConnection('connecting')
  if (!state.bootstrapLoaded) renderSessionList()
  try {
    await loadBootstrap({ silent: true })
  } catch (error) {
    // A 401 is already handled by handleAuthLost (login view). Any other
    // failure (timeout, offline, DSH restarting) must not log the phone out:
    // stay on the list and show a retryable connection notice.
    if (error instanceof ApiError && error.code === 'auth/required') return
    return
  }
  startListPolling()
  const chatId = parseChatHash()
  if (chatId) {
    await enterChat(chatId, { pushState: false })
  }
}

async function handlePopState() {
  if (!state.auth) return
  closeSheets()
  const chatId = parseChatHash()
  if (chatId) {
    if (state.current?.sessionId !== chatId) await enterChat(chatId, { pushState: false })
  } else if (state.current) {
    leaveChat()
  }
}

function leaveChat() {
  fileViewerCleanupOnLeave()
  disconnectStream()
  hideCommandMenu()
  state.current = null
  state.images = []
  state.files = []
  const composer = $('#composerInput')
  if (composer) {
    composer.value = ''
    autoResizeComposer()
  }
  if (location.hash.startsWith('#chat=')) {
    history.replaceState(null, '', location.pathname + location.search)
  }
  showView('list')
  void refreshBootstrap(false)
}

function goBack() {
  if (history.state && history.state.chat) {
    history.back()
  } else {
    leaveChat()
  }
}

// ---------------------------------------------------------------------------
// Session list
// ---------------------------------------------------------------------------

async function loadBootstrap({ silent = false } = {}) {
  try {
    const data = await api('/bootstrap')
    state.sessions = Array.isArray(data.sessions) ? data.sessions : []
    state.workspaces = Array.isArray(data.workspaces) ? data.workspaces : []
    state.presets = Array.isArray(data.presets) ? data.presets : []
    state.defaultCwd = typeof data.defaultCwd === 'string' ? data.defaultCwd : ''
    if (Array.isArray(data.pendingQuestions)) {
      state.pendingQuestions = new Map(
        data.pendingQuestions
          .filter(question => question && typeof question.id === 'string')
          .map(question => [question.id, question]),
      )
    }
    if (Array.isArray(data.pendingApprovals)) {
      state.pendingApprovals = new Map(
        data.pendingApprovals
          .filter(approval => approval && typeof approval.id === 'string')
          .map(approval => [approval.id, approval]),
      )
    }
    if (data.device) state.device = String(data.device)
    state.bootstrapLoaded = true
    const deviceEl = $('#deviceName')
    if (deviceEl) deviceEl.textContent = state.device || '这台电脑'
    setListConnection('online')
    renderSessionList()
  } catch (error) {
    if (!(error instanceof ApiError && error.code === 'auth/required')) {
      setListConnection('offline', error.message || '读取会话失败')
    }
    if (!silent) showToast(error.message || '读取会话失败')
    throw error
  }
}

function setListConnection(status, message = '') {
  state.listConnection = status
  const indicator = $('#listOnline')
  const text = $('#listOnlineText')
  const notice = $('#listNotice')
  const noticeText = $('#listNoticeText')
  if (!indicator || !text || !notice || !noticeText) return
  const offline = status === 'offline'
  indicator.classList.toggle('offline', offline)
  if (status === 'online') {
    text.textContent = '在线'
    notice.hidden = true
    return
  }
  if (status === 'connecting') {
    text.textContent = '连接中…'
    notice.hidden = true
    return
  }
  text.textContent = '连接中断'
  noticeText.textContent = state.bootstrapLoaded
    ? `与电脑端的连接中断：${message || '请检查网络'}`
    : `连接不上电脑端：${message || '请检查网络'}`
  notice.hidden = false
}

async function refreshBootstrap(feedback = false) {
  if (state.refreshing) return
  state.refreshing = true
  const button = $('#refreshBtn')
  if (button) button.disabled = true
  try {
    await loadBootstrap({ silent: true })
    if (feedback) showToast('会话已刷新')
  } catch (error) {
    if (feedback && !(error instanceof ApiError && error.code === 'auth/required')) {
      showToast(error.message || '刷新失败')
    }
  } finally {
    state.refreshing = false
    if (button) button.disabled = false
  }
}

function startListPolling() {
  if (state.listTimer) return
  state.listTimer = setInterval(() => {
    if (state.auth && state.view === 'list' && !document.hidden) {
      void refreshBootstrap(false)
    }
  }, 10_000)
}

function sessionTitle(summary) {
  const title = typeof summary.title === 'string' ? summary.title.trim() : ''
  if (title) return title
  return summary.blank ? '新会话' : '未命名会话'
}

function renderSessionList() {
  const list = $('#sessionList')
  const empty = $('#listEmpty')
  const count = $('#sessionCount')
  const sessions = state.sessions
  if (!state.bootstrapLoaded) {
    list.innerHTML = ''
    empty.hidden = true
    count.textContent = ''
    return
  }
  count.textContent = sessions.length ? `${sessions.length} 个会话` : ''
  if (sessions.length === 0) {
    list.innerHTML = ''
    empty.hidden = false
    return
  }
  empty.hidden = true
  const waitingSessionIds = new Set([...state.pendingQuestions.values()].map(question => question.sessionId))
  const approvalSessionIds = new Set([...state.pendingApprovals.values()].map(approval => approval.sessionId))
  list.innerHTML = sessions.map(summary => {
    const title = sessionTitle(summary)
    const workspace = basename(summary.cwd) || '未指定目录'
    const running = Boolean(summary.running)
    const badges = []
    if (approvalSessionIds.has(summary.sessionId)) badges.push('<span class="question-badge approval-badge">待审批</span>')
    else if (waitingSessionIds.has(summary.sessionId)) badges.push('<span class="question-badge">待回答</span>')
    if (running) badges.push('<span class="run-badge"><i></i>运行中</span>')
    if (summary.blank) badges.push('<span class="blank-badge">空白</span>')
    return `
      <button class="session-card${running ? ' is-running' : ''}" type="button" data-session-id="${esc(summary.sessionId)}">
        <span class="session-glyph" aria-hidden="true">
          ${running
            ? '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12h3l2.2-6 4 12 2.2-6H20"></path></svg>'
            : '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a8.5 8.5 0 0 1-8.5 8.5H5.5L3 21l.6-3.5A8.5 8.5 0 1 1 21 12Z"></path><path d="M8.5 11h7M8.5 14.2h4.2"></path></svg>'
          }
        </span>
        <span class="session-main">
          <span class="session-top">
            <span class="session-title">${esc(title)}</span>
            <span class="session-time">${esc(formatRelative(summary.updatedAt))}</span>
          </span>
          <span class="session-sub">
            <span class="session-workspace">
              <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2.2h7a2 2 0 0 1 2 2v7.8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2V7.5Z"></path></svg>
              ${esc(workspace)}
            </span>
            ${badges.join('')}
          </span>
        </span>
      </button>
    `
  }).join('')
}

// ---------------------------------------------------------------------------
// New session sheet
// ---------------------------------------------------------------------------

function openNewSheet() {
  if (!state.auth) return
  fillNewSheet()
  openSheet('newSheet')
  const select = $('#workspaceSelect')
  if (select) select.focus()
}

function fillNewSheet() {
  const select = $('#workspaceSelect')
  const presets = $('#presetSelect')
  const custom = $('#customCwd')
  const options = []
  if (state.workspaces.length > 0) {
    state.workspaces.forEach((workspace, index) => {
      const label = `${workspace.title || basename(workspace.path) || '工作区'} — ${workspace.path}`
      options.push(`<option value="ws:${index}">${esc(label)}</option>`)
    })
  } else if (state.defaultCwd) {
    options.push(`<option value="__default__">默认目录 — ${esc(state.defaultCwd)}</option>`)
  }
  options.push('<option value="__custom__">自定义路径…</option>')
  select.innerHTML = options.join('')
  const preferredWorkspace = state.workspaces.findIndex(workspace => workspace.path === state.defaultCwd)
  if (state.workspaces.length > 0) {
    select.value = `ws:${preferredWorkspace >= 0 ? preferredWorkspace : 0}`
  } else {
    select.value = state.defaultCwd ? '__default__' : '__custom__'
  }

  const presetOptions = []
  if (state.presets.length === 0) {
    presetOptions.push('<option value="">默认预设</option>')
  } else {
    for (const preset of state.presets) {
      const label = preset.name || preset.id
      presetOptions.push(`<option value="${esc(preset.id)}"${preset.isDefault ? ' selected' : ''}>${esc(label)}</option>`)
    }
  }
  presets.innerHTML = presetOptions.join('')
  if (state.presets.length > 0 && !state.presets.some(preset => preset.isDefault)) {
    presets.selectedIndex = 0
  }
  custom.value = state.defaultCwd
  toggleCustomCwd()
}

function toggleCustomCwd() {
  const select = $('#workspaceSelect')
  const custom = $('#customCwd')
  custom.hidden = select.value !== '__custom__'
}

async function createSession() {
  const select = $('#workspaceSelect')
  const custom = $('#customCwd')
  const presets = $('#presetSelect')
  const button = $('#newCreateBtn')
  let cwd = ''
  let workspaceId = ''
  if (select.value === '__custom__') {
    cwd = custom.value.trim()
    if (!cwd) {
      showToast('请填写电脑上的工作目录绝对路径')
      custom.focus()
      return
    }
  } else if (select.value === '__default__') {
    cwd = state.defaultCwd
  } else {
    const index = Number(select.value.split(':')[1])
    const workspace = state.workspaces[index]
    if (!workspace) {
      showToast('工作目录已失效，请刷新后重试')
      return
    }
    cwd = workspace.path
    if (workspace.id && !workspace.id.startsWith('cwd:')) workspaceId = workspace.id
  }
  const body = {}
  if (workspaceId) body.workspaceId = workspaceId
  else if (cwd) body.cwd = cwd
  if (presets.value) body.agentPreset = presets.value
  button.disabled = true
  const originalLabel = button.textContent
  button.textContent = '正在创建…'
  try {
    const created = await api('/sessions', { method: 'POST', body })
    closeSheets()
    const sessionId = created.sessionId
    if (sessionId && !state.sessions.some(item => item.sessionId === sessionId)) {
      state.sessions.unshift({
        sessionId,
        title: '',
        cwd,
        updatedAt: Date.now(),
        running: false,
        blank: true,
      })
    }
    await enterChat(sessionId, { pushState: true })
    void refreshBootstrap(false)
  } catch (error) {
    showToast(error.message || '新建会话失败')
  } finally {
    button.disabled = false
    button.textContent = originalLabel
  }
}

// ---------------------------------------------------------------------------
// Chat lifecycle
// ---------------------------------------------------------------------------

function chatTitleText(current) {
  if (current.title) return current.title
  if (current.blank) return '新会话'
  return `会话 ${shortId(current.sessionId)}`
}

async function enterChat(sessionId, { pushState = true } = {}) {
  if (!sessionId) return
  fileViewerCleanupOnLeave()
  disconnectStream()
  const summary = state.sessions.find(item => item.sessionId === sessionId) || null
  if (pushState) {
    history.pushState({ chat: sessionId }, '', `#chat=${encodeURIComponent(sessionId)}`)
  }
  state.current = {
    sessionId,
    title: summary?.title || '',
    blank: summary?.blank ?? false,
    cwd: summary?.cwd || '',
    agentPreset: '',
    createdAt: 0,
    running: Boolean(summary?.running),
    active: false,
    pendingInput: [],
    queue: [],
    queueCount: 0,
    queueEditing: null,
    queueCollapsed: true,
    entries: [],
    entryNodes: new Map(),
    toolCalls: new Map(),
    localSeq: 0,
    hasMore: false,
    oldestSeq: null,
    loadingOlder: false,
    stream: null,
    streamingSlot: null,
    emptyEl: null,
    streamView: null,
    ws: null,
    reconnectTimer: null,
    errors: 0,
    connection: 'connecting',
    loaded: false,
    terminalError: null,
    modelSelection: null,
    modelCatalog: null,
    modelLoading: true,
    modelError: '',
    modelPromise: null,
    stats: null,
    tokenUsage: null,
    contextPressure: null,
    contextBreakdown: null,
    permissionData: null,
    permissionLoading: false,
    permissionError: '',
    permissionPromise: null,
    commands: null,
    commandsLoading: false,
    commandsPromise: null,
    commandsError: '',
    commandEntries: new Map(),
    teamData: null,
    teamLoading: false,
    teamError: '',
    teamPromise: null,
    subagentSettings: null,
    subagentLoading: false,
    subagentError: '',
    subagentPromise: null,
  }
  state.images = []
  state.files = []
  state.mode = 'queue'
  state.submitting = false
  hideCommandMenu()
  const composer = $('#composerInput')
  if (composer) {
    composer.value = ''
    composer.disabled = false
    autoResizeComposer()
  }
  $('#attachBtn').disabled = false
  showView('chat')
  renderChatInfoCollapse()
  updateChatHeader()
  updateChatStatus()
  updateConnectionBar()
  resetTranscript()
  renderImagePreviews()
  renderFilePreviews()
  updateComposer()
  renderModelBar()
  renderChatStats()
  renderQueuePanel()
  renderQuestionPanel()
  renderApprovalPanel()
  updateHistoryLoader()
  connectStream()
  void loadModelState(state.current)
}

function closeSocket(current) {
  if (!current) return
  if (current.reconnectTimer) {
    clearTimeout(current.reconnectTimer)
    current.reconnectTimer = null
  }
  if (current.ws) {
    const ws = current.ws
    current.ws = null
    ws.onopen = null
    ws.onmessage = null
    ws.onerror = null
    ws.onclose = null
    try { ws.close() } catch {}
  }
}

function disconnectStream() {
  closeSocket(state.current)
}

function reconnectStream() {
  if (!state.current) return
  closeSocket(state.current)
  state.current.terminalError = null
  state.current.connection = 'connecting'
  state.current.errors = 0
  const composer = $('#composerInput')
  if (composer) composer.disabled = false
  $('#attachBtn').disabled = false
  updateConnectionBar()
  updateChatHeader()
  updateComposer()
  renderModelBar()
  connectStream()
}

function sendSocketPresence(ws) {
  if (!ws) return
  try {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ t: 'presence', visible: document.visibilityState === 'visible' }))
    }
  } catch {}
}

function connectStream() {
  const current = state.current
  if (!current || current.terminalError) return
  closeSocket(current)
  current.connection = 'connecting'
  updateConnectionBar()
  updateChatHeader()
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:'
  const ws = new WebSocket(`${scheme}//${location.host}/api/sessions/${encodeURIComponent(current.sessionId)}/ws`)
  current.ws = ws
  ws.onopen = () => {
    if (state.current !== current || current.ws !== ws) return
    current.connection = 'live'
    current.errors = 0
    updateConnectionBar()
    updateChatHeader()
    sendSocketPresence(ws)
  }
  ws.onmessage = event => {
    if (state.current !== current || current.ws !== ws) return
    let message
    try { message = JSON.parse(event.data) } catch { return }
    handleServerMessage(message, current)
  }
  ws.onerror = () => {
    if (state.current !== current || current.ws !== ws) return
    current.connection = 'reconnecting'
    updateConnectionBar()
    updateChatHeader()
  }
  ws.onclose = () => {
    if (state.current !== current || current.ws !== ws) return
    current.ws = null
    if (current.terminalError) return
    current.connection = 'reconnecting'
    current.errors += 1
    updateConnectionBar()
    updateChatHeader()
    if (current.reconnectTimer) clearTimeout(current.reconnectTimer)
    const delay = Math.min(8000, 800 * Math.pow(1.5, Math.min(current.errors, 5)))
    current.reconnectTimer = setTimeout(() => {
      current.reconnectTimer = null
      if (state.current !== current) return
      if (current.errors >= 3) {
        void api('/auth/status', { skipAuthRedirect: true }).then(status => {
          if (state.current !== current) return
          if (!status.authenticated) {
            handleAuthLost()
            return
          }
          connectStream()
        }).catch(() => {
          connectStream()
        })
      } else {
        connectStream()
      }
    }, delay)
  }
}

function updateConnectionBar() {
  const bar = $('#connectionBar')
  const current = state.current
  if (!current) {
    bar.hidden = true
    bar.classList.remove('is-terminal')
    return
  }
  if (current.terminalError) {
    bar.hidden = false
    bar.classList.add('is-terminal')
    bar.textContent = `${current.terminalError} · 点击返回会话列表`
    return
  }
  bar.classList.remove('is-terminal')
  bar.hidden = current.connection === 'live'
  bar.textContent = current.connection === 'connecting' ? '正在连接会话…' : '连接中断，正在重连…'
}

function updateChatHeader() {
  const current = state.current
  if (!current) return
  $('#chatTitle').textContent = chatTitleText(current)
  const parts = []
  const workspace = basename(current.cwd)
  if (workspace) parts.push(workspace)
  if (current.terminalError) parts.push(current.terminalError)
  else if (current.connection !== 'live') parts.push(current.connection === 'connecting' ? '连接中' : '重连中')
  else parts.push(current.running ? '运行中' : '空闲')
  if (current.queueCount > 0) parts.push(`${current.queueCount} 条排队`)
  if (state.chatInfoCollapsed) {
    const context = contextOccupancyOf(current)
    if (context) parts.push(`上下文 ${context.percent}%`)
  }
  const metaEl = $('#chatMeta')
  metaEl.textContent = parts.join(' · ')
  const info = state.chatInfoCollapsed ? modelBarInfo(current) : null
  metaEl.title = info?.name && info.name !== '读取中…' && info.name !== '模型信息不可用'
    ? `${info.effort ? `${info.name} · 思考 ${info.effort}` : info.name} · 点击右上箭头展开模型与统计`
    : ''
  updateDocumentTitle()
}

function renderChatInfoCollapse() {
  const topInfo = $('#chatTopInfo')
  const toggle = $('#chatInfoToggleBtn')
  const collapsed = Boolean(state.chatInfoCollapsed)
  if (topInfo) topInfo.hidden = collapsed
  if (toggle) {
    const expanded = !collapsed
    toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false')
    toggle.setAttribute('aria-label', expanded ? '折叠模型与统计信息' : '展开模型与统计信息')
    toggle.title = expanded ? '折叠模型与统计信息' : '展开模型与统计信息'
  }
}

function toggleChatInfoCollapsed() {
  state.chatInfoCollapsed = !state.chatInfoCollapsed
  try { localStorage.setItem('dsh-phone-remote-topinfo-collapsed', state.chatInfoCollapsed ? '1' : '0') } catch {}
  renderChatInfoCollapse()
  updateChatHeader()
}

function formatTokenCount(value) {
  const n = Number(value) || 0
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}k`
  return String(Math.round(n))
}

const CONTEXT_RING_RADIUS = 5.5
const CONTEXT_RING_CIRCUMFERENCE = 2 * Math.PI * CONTEXT_RING_RADIUS

function contextOccupancyOf(current) {
  const pressure = current?.contextPressure
  if (!pressure || typeof pressure !== 'object') return null
  const usedTokens = typeof pressure.projectedTokens === 'number' && Number.isFinite(pressure.projectedTokens)
    ? pressure.projectedTokens
    : typeof pressure.pressureTokens === 'number' && Number.isFinite(pressure.pressureTokens)
      ? pressure.pressureTokens
      : undefined
  const contextWindow = typeof pressure.contextWindow === 'number' && Number.isFinite(pressure.contextWindow) && pressure.contextWindow > 0
    ? pressure.contextWindow
    : undefined
  if (usedTokens === undefined || contextWindow === undefined) return null
  return {
    percent: Math.min(100, Math.round((usedTokens / contextWindow) * 100)),
    usedTokens,
    contextWindow,
  }
}

function renderContextMeter() {
  const button = $('#contextMeterBtn')
  if (!button) return
  const current = state.current
  const context = current && !current.terminalError ? contextOccupancyOf(current) : null
  if (!context) {
    button.hidden = true
    button.setAttribute('aria-expanded', 'false')
    return
  }
  button.hidden = false
  const percent = $('#contextPercent')
  if (percent) percent.textContent = `${context.percent}%`
  const fill = $('#contextRingFill')
  if (fill) fill.style.strokeDasharray = `${(CONTEXT_RING_CIRCUMFERENCE * context.percent) / 100} ${CONTEXT_RING_CIRCUMFERENCE}`
  button.setAttribute('aria-label', `上下文已用 ${context.percent}%，查看上下文占用详情`)
  button.title = `上下文已用 ${context.percent}%`
  const sheet = $('#contextSheet')
  if (sheet && !sheet.hidden) renderContextSheet()
  if (state.chatInfoCollapsed) updateChatHeader()
}

function renderContextSheet() {
  const current = state.current
  const context = contextOccupancyOf(current)
  if (!context) return
  const summary = $('#contextSheetSummary')
  if (summary) summary.textContent = `上下文已用 ${context.percent}% · 约 ${formatTokenCount(context.usedTokens)} / ${formatTokenCount(context.contextWindow)} tokens`
  const breakdown = current?.contextBreakdown && typeof current.contextBreakdown === 'object' ? current.contextBreakdown : null
  const rows = [
    ['system', '系统提示', Number(breakdown?.systemTokens) || 0, 'context-seg-system'],
    ['tools', '工具定义', Number(breakdown?.toolsTokens) || 0, 'context-seg-tools'],
    ['messages', '对话消息', Number(breakdown?.messageTokens) || 0, 'context-seg-messages'],
  ]
  const total = rows.reduce((sum, row) => sum + row[2], 0)
  const bar = $('#contextSheetBar')
  if (bar) {
    bar.replaceChildren()
    const segments = breakdown && total > 0
      ? rows.map(row => ({ width: (context.percent * row[2]) / total, color: row[3] })).filter(segment => segment.width > 0)
      : [{ width: context.percent, color: 'context-seg-total' }]
    if (segments.length === 0) segments.push({ width: context.percent, color: 'context-seg-total' })
    for (const segment of segments) {
      const part = document.createElement('i')
      part.className = segment.color
      part.style.width = `${segment.width}%`
      bar.appendChild(part)
    }
  }
  const list = $('#contextSheetBreakdown')
  if (list) {
    list.replaceChildren()
    if (breakdown) {
      for (const [, label, value, color] of rows) {
        const row = document.createElement('div')
        row.className = 'context-break-row'
        const name = document.createElement('span')
        name.className = 'context-break-label'
        const swatch = document.createElement('i')
        swatch.className = `context-swatch ${color}`
        swatch.setAttribute('aria-hidden', 'true')
        name.append(swatch, document.createTextNode(label))
        const amount = document.createElement('strong')
        amount.textContent = `~${formatTokenCount(value)}`
        row.append(name, amount)
        list.appendChild(row)
      }
    } else {
      const note = document.createElement('p')
      note.className = 'context-note'
      note.textContent = 'DSH 还没有返回组成分解，当前只显示总占用。'
      list.appendChild(note)
    }
  }
}

function renderChatStats() {
  const row = $('#chatStats')
  if (!row) return
  const current = state.current
  if (!current || current.terminalError) {
    row.hidden = true
    renderContextMeter()
    return
  }
  const stats = current.stats
  const usage = current.tokenUsage
  const decodeMs = Number(stats?.decodeMs) || 0
  const decodeTokens = Number(stats?.decodeTokens) || 0
  const speed = stats && decodeMs > 0 && decodeTokens >= 0
    ? decodeTokens / (decodeMs / 1_000)
    : null
  const billedInput = usage
    ? (Number(usage.uncachedInputTokens) || 0) + (Number(usage.cacheReadTokens) || 0) + (Number(usage.cacheWriteTokens) || 0)
    : 0
  const totalTokens = billedInput + (Number(usage?.outputTokens) || 0)
  const hasUsage = Boolean(usage) && totalTokens > 0
  const context = contextOccupancyOf(current)
  if (speed === null && !hasUsage && !context) {
    row.hidden = true
    renderContextMeter()
    return
  }
  const speedEl = $('#chatSpeed')
  const tokensEl = $('#chatTokens')
  const cacheEl = $('#chatCacheHit')
  if (speedEl) {
    if (speed === null) speedEl.textContent = '—'
    else {
      const rounded = speed >= 10 ? Math.round(speed) : Math.round(speed * 10) / 10
      speedEl.textContent = `${rounded} tok/s`
    }
  }
  if (tokensEl) tokensEl.textContent = hasUsage ? formatTokenCount(totalTokens) : '—'
  if (cacheEl) {
    const cacheRead = Number(usage?.cacheReadTokens) || 0
    cacheEl.textContent = billedInput > 0 ? `${Math.floor((cacheRead / billedInput) * 1000) / 10}%` : '—'
  }
  row.hidden = false
  renderContextMeter()
}

function applyChatState(current, message) {
  if (!current || state.current !== current) return
  current.running = Boolean(message.running)
  current.active = Boolean(message.active)
  current.queueCount = Number(message.queueCount)
    || (Array.isArray(message.queue) ? message.queue.length : 0)
  current.pendingInput = Array.isArray(message.pendingInput) ? message.pendingInput : []
  current.queue = Array.isArray(message.queue) ? message.queue : []
  updateChatStatus()
  updateChatHeader()
  updateComposer()
  updateStreamingSlot()
  renderQueuePanel()
}

async function refreshChatState(current) {
  if (!current || state.current !== current) return
  try {
    const data = await api(`/sessions/${encodeURIComponent(current.sessionId)}/state`)
    if (state.current === current) applyChatState(current, data)
  } catch {
    // The next WebSocket state poll will resynchronize this.
  }
}

function renderQueuePanel() {
  const panel = $('#queuePanel')
  const list = $('#queueList')
  const countLabel = $('#queueCountLabel')
  if (!panel || !list) return
  const current = state.current
  const queue = Array.isArray(current?.queue) ? current.queue : []
  if (!current || current.terminalError || queue.length === 0) {
    if (current) {
      current.queueEditing = null
      current.queueCollapsed = true
    }
    panel.hidden = true
    list.replaceChildren()
    return
  }
  if (current.queueEditing && !queue.some(item => item.id === current.queueEditing.id)) {
    current.queueEditing = null
  }
  const active = document.activeElement
  const focusEdit = active && typeof active.matches === 'function' && active.matches('[data-queue-edit-input]')
    ? { id: active.dataset.queueId, start: active.selectionStart, end: active.selectionEnd }
    : null
  panel.hidden = false
  if (countLabel) countLabel.textContent = `${queue.length} 条`
  const queueExpanded = !current.queueCollapsed || Boolean(current.queueEditing)
  const toggle = $('#queueToggleBtn')
  if (toggle) {
    toggle.disabled = Boolean(current.queueEditing)
    toggle.setAttribute('aria-expanded', String(queueExpanded))
    toggle.setAttribute('aria-label', `${queueExpanded ? '折叠' : '展开'}排队消息（${queue.length} 条）`)
    toggle.title = queueExpanded ? '折叠排队消息' : '展开排队消息'
    const chevron = toggle.querySelector('.queue-chevron')
    if (chevron) chevron.hidden = false
  }
  list.hidden = !queueExpanded
  if (!queueExpanded) {
    list.replaceChildren()
    return
  }
  list.replaceChildren()
  const placementNames = { queued: '排队', steering: '插队中', context: '上下文' }
  queue.forEach((item, index) => {
    const editing = current.queueEditing?.id === item.id
    const card = document.createElement('article')
    card.className = `queue-item${editing ? ' is-editing' : ''}`
    const head = document.createElement('div')
    head.className = 'queue-item-head'
    const number = document.createElement('span')
    number.className = 'queue-index'
    number.textContent = `#${index + 1}`
    const placement = document.createElement('span')
    placement.className = `queue-placement${item.placement === 'steering' ? ' is-steering' : item.placement === 'context' ? ' is-context' : ''}`
    placement.textContent = placementNames[item.placement] || placementNames.queued
    head.append(number, placement)
    if (Number(item.images) > 0) {
      const images = document.createElement('span')
      images.textContent = `图片 × ${Number(item.images)}`
      head.appendChild(images)
    }
    for (const file of item.files || []) {
      const fileTag = document.createElement('span')
      fileTag.textContent = `文件：${file.name || '文件'}`
      head.appendChild(fileTag)
    }
    card.appendChild(head)
    if (editing) {
      const textarea = document.createElement('textarea')
      textarea.className = 'queue-edit-input'
      textarea.rows = 3
      textarea.value = current.queueEditing.text
      textarea.dataset.queueEditInput = ''
      textarea.dataset.queueId = item.id
      textarea.setAttribute('aria-label', `编辑第 ${index + 1} 条排队消息`)
      textarea.spellcheck = false
      card.appendChild(textarea)
    } else {
      const text = document.createElement('p')
      text.className = 'queue-item-text'
      text.textContent = item.text || (Number(item.images) > 0 || (item.files || []).length > 0 ? '（附件消息，无文字）' : '（无文本内容）')
      card.appendChild(text)
    }
    const actions = document.createElement('div')
    actions.className = 'queue-item-actions'
    if (editing) {
      const save = document.createElement('button')
      save.type = 'button'
      save.className = 'queue-action is-primary'
      save.dataset.queueAction = 'save-edit'
      save.dataset.queueId = item.id
      save.disabled = !String(current.queueEditing.text || '').trim()
      save.textContent = '保存'
      const cancel = document.createElement('button')
      cancel.type = 'button'
      cancel.className = 'queue-action'
      cancel.dataset.queueAction = 'cancel-edit'
      cancel.dataset.queueId = item.id
      cancel.textContent = '取消'
      actions.append(save, cancel)
    } else {
      const editable = Number(item.images || 0) === 0 && (item.files || []).length === 0 && String(item.text || '').trim() !== ''
      const edit = document.createElement('button')
      edit.type = 'button'
      edit.className = 'queue-action'
      edit.dataset.queueAction = 'edit'
      edit.dataset.queueId = item.id
      edit.textContent = '编辑'
      edit.disabled = !editable
      edit.title = editable ? '修改这条排队消息的文字' : '带图片/文件或没有文字的排队消息不支持编辑'
      edit.setAttribute('aria-label', editable ? `编辑第 ${index + 1} 条排队消息` : `第 ${index + 1} 条排队消息不支持编辑`)
      actions.appendChild(edit)
      if (item.placement === 'queued') {
        const steer = document.createElement('button')
        steer.type = 'button'
        steer.className = 'queue-action is-primary'
        steer.dataset.queueAction = 'steer'
        steer.dataset.queueId = item.id
        steer.textContent = '插队'
        actions.appendChild(steer)
      }
      const remove = document.createElement('button')
      remove.type = 'button'
      remove.className = 'queue-action is-danger'
      remove.dataset.queueAction = 'remove'
      remove.dataset.queueId = item.id
      remove.textContent = '移除'
      actions.appendChild(remove)
    }
    card.appendChild(actions)
    list.appendChild(card)
  })
  if (focusEdit) {
    const input = list.querySelector('[data-queue-edit-input]')
    if (input && input.dataset.queueId === focusEdit.id) {
      input.focus()
      try {
        input.setSelectionRange(
          Math.min(Number(focusEdit.start) || 0, input.value.length),
          Math.min(Number(focusEdit.end) || 0, input.value.length),
        )
      } catch {}
    }
  }
}

function toggleQueueCollapsed() {
  const current = state.current
  if (!current || !current.queue?.length || current.queueEditing) return
  current.queueCollapsed = !current.queueCollapsed
  renderQueuePanel()
}

function beginQueueEdit(itemId) {
  const current = state.current
  const item = current?.queue?.find(entry => entry.id === itemId)
  if (!current || !item) return
  if (Number(item.images || 0) > 0 || (item.files || []).length > 0 || !String(item.text || '').trim()) {
    showToast('带图片/文件或没有文字的排队消息不支持编辑')
    return
  }
  current.queueEditing = { id: itemId, text: String(item.text || ''), original: String(item.text || '') }
  renderQueuePanel()
  const input = $('#queueList [data-queue-edit-input]')
  if (input) {
    input.focus()
    try { input.setSelectionRange(input.value.length, input.value.length) } catch {}
  }
}

function cancelQueueEdit() {
  const current = state.current
  if (!current?.queueEditing) return
  current.queueEditing = null
  renderQueuePanel()
}

async function saveQueueEdit(itemId) {
  const current = state.current
  const editing = current?.queueEditing
  if (!current || !editing || editing.id !== itemId) return
  if (!String(editing.text || '').trim()) {
    showToast('排队消息内容不能为空')
    const input = $('#queueList [data-queue-edit-input]')
    if (input) input.focus()
    return
  }
  if (editing.text === editing.original) {
    cancelQueueEdit()
    showToast('排队消息没有修改')
    return
  }
  try {
    await api(`/sessions/${encodeURIComponent(current.sessionId)}/queue`, {
      method: 'POST',
      body: { itemId, action: 'edit', text: editing.text },
    })
    if (state.current !== current) return
    current.queueEditing = null
    renderQueuePanel()
    showToast('排队消息已修改')
    await refreshChatState(current)
  } catch (error) {
    showToast(error.message || '修改排队消息失败')
    await refreshChatState(current)
  }
}

async function updateQueueItem(current, itemId, action) {
  if (!current || state.current !== current || !itemId) return
  if (action === 'remove' && !window.confirm('从队列移除这条消息？')) return
  try {
    await api(`/sessions/${encodeURIComponent(current.sessionId)}/queue`, {
      method: 'POST',
      body: { itemId, action },
    })
    showToast(action === 'steer' ? '已插队' : '已移除排队消息')
    await refreshChatState(current)
  } catch (error) {
    showToast(error.message || '排队消息操作失败')
    await refreshChatState(current)
  }
}

function setPendingQuestions(list) {
  const next = new Map()
  for (const question of Array.isArray(list) ? list : []) {
    if (question && typeof question.id === 'string') next.set(question.id, question)
  }
  state.pendingQuestions = next
  if (state.view === 'list' && state.bootstrapLoaded) renderSessionList()
  renderQuestionPanel()
  updateChatStatus()
}

function pendingQuestionForCurrent() {
  const current = state.current
  if (!current) return null
  for (const question of state.pendingQuestions.values()) {
    if (question.sessionId === current.sessionId) return question
  }
  return null
}

function hideQuestionError() {
  const error = $('#questionError')
  if (error) {
    error.hidden = true
    error.textContent = ''
  }
}

function showQuestionError(message) {
  const error = $('#questionError')
  if (error) {
    error.textContent = message
    error.hidden = false
  }
}

function submittedOptionLabel(question, label) {
  const match = /^(.*?)\s*\(Recommended\)\s*$/.exec(label)
  if (!match) return label
  return (question.options || []).some(option => option.label === match[1]) ? label : match[1]
}

function renderQuestionPanel() {
  const panel = $('#questionPanel')
  const body = $('#questionBody')
  if (!panel || !body) return
  const question = pendingQuestionForCurrent()
  if (!question) {
    panel.hidden = true
    body.replaceChildren()
    delete body.dataset.questionId
    hideQuestionError()
    return
  }
  panel.hidden = false
  if (body.dataset.questionId === question.id) return
  body.dataset.questionId = question.id
  body.replaceChildren()
  hideQuestionError()
  const progress = $('#questionProgress')
  if (progress) progress.textContent = `共 ${question.questions.length} 题`
  const hasIntent = question.questions.some(item => item.intent)
  const skip = $('#questionSkipBtn')
  if (skip) skip.hidden = hasIntent
  const submit = $('#questionSubmitBtn')
  if (submit) {
    submit.disabled = false
    submit.textContent = '提交回答'
  }

  question.questions.forEach((item, index) => {
    const card = document.createElement('section')
    card.className = 'question-item'
    card.dataset.questionIndex = String(index)
    if (item.header) {
      const header = document.createElement('div')
      header.className = 'question-header'
      header.textContent = item.header
      card.appendChild(header)
    }
    const text = document.createElement('p')
    text.className = 'question-text'
    text.textContent = item.question || ''
    card.appendChild(text)
    if (item.detail) {
      const details = document.createElement('details')
      details.className = 'question-detail'
      const summary = document.createElement('summary')
      summary.textContent = '查看详细信息'
      const detailBody = document.createElement('div')
      detailBody.className = 'question-detail-body'
      detailBody.textContent = item.detail
      details.append(summary, detailBody)
      card.appendChild(details)
    }
    if (Array.isArray(item.options) && item.options.length > 0) {
      const options = document.createElement('div')
      options.className = 'question-options'
      item.options.forEach(option => {
        const label = document.createElement('label')
        label.className = 'question-option'
        const input = document.createElement('input')
        input.type = item.multiSelect ? 'checkbox' : 'radio'
        input.name = `question-${question.id}-${index}`
        input.value = option.label
        const optionText = document.createElement('span')
        optionText.className = 'question-option-text'
        const title = document.createElement('span')
        title.textContent = option.label
        optionText.appendChild(title)
        if (option.description) {
          const description = document.createElement('span')
          description.className = 'question-option-desc'
          description.textContent = option.description
          optionText.appendChild(description)
        }
        label.append(input, optionText)
        options.appendChild(label)
      })
      card.appendChild(options)
    }
    if (!item.intent) {
      const custom = document.createElement('input')
      custom.type = 'text'
      custom.className = 'question-custom'
      custom.placeholder = Array.isArray(item.options) && item.options.length > 0
        ? '其他答案（可输入文字）'
        : '输入你的回答…'
      custom.setAttribute('aria-label', `回答：${item.question || ''}`)
      card.appendChild(custom)
    }
    body.appendChild(card)
  })
}

function questionAnswerFor(question, index, skipAll) {
  const card = document.querySelector(`#questionBody .question-item[data-question-index="${index}"]`)
  if (!card || skipAll) return { id: question.id, selected: [] }
  const selected = [...card.querySelectorAll('input[type="radio"]:checked, input[type="checkbox"]:checked')]
    .map(input => submittedOptionLabel(question, input.value))
  const customInput = card.querySelector('.question-custom')
  const custom = customInput ? customInput.value.trim() : ''
  if (!question.multiSelect && custom) selected.length = 0
  return { id: question.id, selected, ...(custom ? { custom } : {}) }
}

async function submitQuestion(skipAll = false) {
  const current = state.current
  const quiz = pendingQuestionForCurrent()
  if (!current || !quiz) return
  const answers = quiz.questions.map((question, index) => questionAnswerFor(question, index, skipAll))
  if (!skipAll) {
    const missing = quiz.questions.some((question, index) =>
      question.intent && answers[index].selected.length === 0 && !answers[index].custom)
    if (missing) {
      showQuestionError('请选择一个答案后再提交。')
      return
    }
  }
  const submit = $('#questionSubmitBtn')
  const skip = $('#questionSkipBtn')
  if (submit) {
    submit.disabled = true
    submit.textContent = '提交中…'
  }
  if (skip) skip.disabled = true
  hideQuestionError()
  try {
    await api(`/sessions/${encodeURIComponent(quiz.sessionId)}/question`, {
      method: 'POST',
      body: { questionId: quiz.id, answers },
    })
    state.pendingQuestions.delete(quiz.id)
    if (state.view === 'list' && state.bootstrapLoaded) renderSessionList()
    renderQuestionPanel()
    updateChatStatus()
    showToast('回答已提交')
  } catch (error) {
    if (error instanceof ApiError && error.code === 'question-not-found') {
      state.pendingQuestions.delete(quiz.id)
      renderQuestionPanel()
      updateChatStatus()
      showToast('这个问题已经结束')
    } else {
      showQuestionError(error.message || '提交回答失败')
    }
  } finally {
    if (submit) {
      submit.disabled = false
      submit.textContent = '提交回答'
    }
    if (skip) skip.disabled = false
  }
}

function pendingApprovalForCurrent() {
  const current = state.current
  if (!current) return null
  for (const approval of state.pendingApprovals.values()) {
    if (approval.sessionId === current.sessionId) return approval
  }
  return null
}

function hideApprovalError() {
  const error = $('#approvalError')
  if (error) {
    error.hidden = true
    error.textContent = ''
  }
}

function showApprovalError(message) {
  const error = $('#approvalError')
  if (error) {
    error.textContent = message
    error.hidden = false
  }
}

function renderApprovalPanel() {
  const panel = $('#approvalPanel')
  const body = $('#approvalBody')
  if (!panel || !body) return
  const approval = pendingApprovalForCurrent()
  if (!approval) {
    panel.hidden = true
    body.replaceChildren()
    hideApprovalError()
    return
  }
  panel.hidden = false
  hideApprovalError()
  body.replaceChildren()
  const tool = document.createElement('div')
  tool.className = 'approval-tool'
  tool.textContent = TOOL_LABELS[approval.toolName] || approval.toolName || '工具权限'
  if (approval.toolName) {
    const code = document.createElement('code')
    code.textContent = approval.toolName
    tool.appendChild(code)
  }
  body.appendChild(tool)
  const reason = document.createElement('p')
  reason.className = 'approval-reason'
  reason.textContent = approval.displayReason || approval.reason || 'DSH 请求执行需要确认权限的操作。'
  body.appendChild(reason)
  const note = document.createElement('p')
  note.className = 'approval-note'
  note.textContent = '「允许一次」只批准本次操作，不会更改当前权限预设。'
  body.appendChild(note)
  const allow = $('#approvalAllowBtn')
  const reject = $('#approvalRejectBtn')
  if (allow) allow.disabled = false
  if (reject) reject.disabled = false
}

async function submitApproval(decision) {
  const current = state.current
  const approval = pendingApprovalForCurrent()
  if (!current || !approval) return
  const allow = $('#approvalAllowBtn')
  const reject = $('#approvalRejectBtn')
  if (allow) allow.disabled = true
  if (reject) reject.disabled = true
  hideApprovalError()
  try {
    await api(`/sessions/${encodeURIComponent(approval.sessionId)}/approval`, {
      method: 'POST',
      body: { approvalId: approval.id, decision },
    })
    state.pendingApprovals.delete(approval.id)
    renderApprovalPanel()
    updateChatStatus()
    showToast(decision === 'allowed-once' ? '已允许本次操作' : '已拒绝本次操作')
  } catch (error) {
    if (error instanceof ApiError && error.code === 'approval-not-found') {
      state.pendingApprovals.delete(approval.id)
      renderApprovalPanel()
      updateChatStatus()
      showToast('这个审批已经结束')
    } else {
      showApprovalError(error.message || '提交审批结果失败')
    }
  } finally {
    if (allow) allow.disabled = false
    if (reject) reject.disabled = false
  }
}

// ---------------------------------------------------------------------------
// Agent team and subagent settings
// ---------------------------------------------------------------------------

function renderTeamSummary() {
  const summary = $('#menuTeamSummary')
  const current = state.current
  if (!summary || !current) return
  if (current.teamData) {
    const taskCount = current.teamData.tasks?.length || 0
    const subagentCount = current.teamData.subagents?.length || 0
    const bits = [current.teamData.enabled ? '已开启' : '未开启']
    if (taskCount) bits.push(`共享任务 ${taskCount}`)
    if (subagentCount) bits.push(`子智能体 ${subagentCount}`)
    summary.textContent = bits.join(' · ')
  } else if (current.teamLoading) summary.textContent = '读取中…'
  else summary.textContent = current.teamError ? '读取失败，点击重试' : '读取中…'
}

async function loadTeamState(current, { force = false } = {}) {
  if (!current || state.current !== current) return null
  if (current.teamPromise && !force) return current.teamPromise
  current.teamLoading = true
  current.teamError = ''
  renderTeamSummary()
  current.teamPromise = (async () => {
    try {
      const data = await api(`/sessions/${encodeURIComponent(current.sessionId)}/team`)
      if (state.current !== current) return null
      current.teamData = {
        enabled: Boolean(data?.enabled),
        tasks: Array.isArray(data?.tasks) ? data.tasks : [],
        subagents: Array.isArray(data?.subagents) ? data.subagents : [],
      }
      current.teamError = ''
      return current.teamData
    } catch (error) {
      if (state.current === current) current.teamError = error.message || '读取智能体团队失败'
      return null
    } finally {
      if (state.current === current) {
        current.teamLoading = false
        current.teamPromise = null
        renderTeamSummary()
        if (!$('#teamSheet').hidden) populateTeamSheet()
      }
    }
  })()
  return current.teamPromise
}

function hideTeamError() {
  const error = $('#teamError')
  if (error) {
    error.hidden = true
    error.textContent = ''
  }
}

function showTeamError(message) {
  const error = $('#teamError')
  if (error) {
    error.textContent = message
    error.hidden = false
  }
}

function populateTeamSheet() {
  const current = state.current
  const toggle = $('#teamEnabledToggle')
  if (!current || !toggle || !current.teamData) return
  toggle.checked = Boolean(current.teamData.enabled)
  hideTeamError()
  const block = $('#teamTasksBlock')
  const list = $('#teamTaskList')
  const tasks = Array.isArray(current.teamData.tasks) ? current.teamData.tasks : []
  if (block) block.hidden = tasks.length === 0
  if (list) {
    list.replaceChildren()
    const labels = { pending: '待处理', in_progress: '进行中', completed: '已完成', deleted: '已删除' }
    for (const task of tasks) {
      const item = document.createElement('div')
      item.className = 'team-task'
      const subject = document.createElement('div')
      subject.textContent = task.subject || task.id || '未命名任务'
      const meta = document.createElement('div')
      meta.className = 'team-task-meta'
      meta.textContent = [labels[task.status] || task.status || '', task.ownerName || '', task.ready ? '可开始' : '']
        .filter(Boolean).join(' · ')
      item.append(subject, meta)
      if (task.description && task.description !== task.subject) {
        const details = document.createElement('details')
        details.className = 'team-task-details'
        const summary = document.createElement('summary')
        summary.textContent = '详情'
        const description = document.createElement('p')
        description.textContent = task.description
        details.append(summary, description)
        item.appendChild(details)
      }
      list.appendChild(item)
    }
  }
  const subagents = Array.isArray(current.teamData.subagents) ? current.teamData.subagents : []
  const subagentBlock = $('#teamSubagentsBlock')
  const subagentList = $('#teamSubagentList')
  if (subagentBlock) subagentBlock.hidden = subagents.length === 0
  if (subagentList) {
    subagentList.replaceChildren()
    for (const item of subagents) {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'team-task team-subagent'
      button.dataset.subagentId = item.sessionId
      const depth = Math.max(0, Number(item.depth) || 1) - 1
      if (depth > 0) button.style.paddingLeft = `${9 + Math.min(depth, 5) * 11}px`
      const title = document.createElement('span')
      title.className = 'team-subagent-title'
      title.textContent = `${depth > 0 ? '↳ ' : ''}${item.title || `子智能体 ${shortId(item.sessionId)}`}`
      const meta = document.createElement('span')
      meta.className = 'team-task-meta'
      meta.textContent = [item.running ? '运行中' : '已结束', item.updatedAt ? formatRelative(item.updatedAt) : '', item.agentPreset || '']
        .filter(Boolean).join(' · ')
      button.append(title, meta)
      button.setAttribute('aria-label', `打开子智能体会话 ${item.title || shortId(item.sessionId)}`)
      subagentList.appendChild(button)
    }
  }
}

async function openTeamSheet() {
  const current = state.current
  if (!current) return
  closeSheets()
  if (!current.teamData) await loadTeamState(current)
  if (state.current !== current) return
  if (!current.teamData) {
    showToast(current.teamError || '读取智能体团队失败')
    return
  }
  openSheet('teamSheet')
  populateTeamSheet()
}


async function applyTeamSetting() {
  const current = state.current
  const toggle = $('#teamEnabledToggle')
  if (!current || !toggle) return
  const enabled = Boolean(toggle.checked)
  if (!enabled && current.teamData?.enabled) {
    const confirmed = window.confirm('关闭智能体团队会隐藏 Team 工具和指导，可能影响提示词缓存；已有任务和子智能体不会被删除。仍要关闭吗？')
    if (!confirmed) return
  }
  const button = $('#teamApplyBtn')
  if (button) button.disabled = true
  hideTeamError()
  try {
    const data = await api(`/sessions/${encodeURIComponent(current.sessionId)}/team`, {
      method: 'POST',
      body: { enabled },
    })
    if (state.current !== current) return
    current.teamData = { ...(current.teamData || { tasks: [] }), enabled: Boolean(data?.enabled ?? enabled) }
    closeSheets()
    renderTeamSummary()
    showToast(enabled ? '智能体团队已开启' : '智能体团队已关闭')
    void loadTeamState(current, { force: true })
  } catch (error) {
    showTeamError(error.message || '保存智能体团队设置失败')
  } finally {
    if (button) button.disabled = false
  }
}

function renderSubagentSummary() {
  const summary = $('#menuSubagentSummary')
  const current = state.current
  if (!summary || !current) return
  const limits = current.subagentSettings?.limits?.values
  if (limits) {
    summary.textContent = `深度 ${limits.maxDepth ?? '—'} · 并行 ${limits.maxActiveSubagents ?? '—'}`
  } else if (current.subagentLoading) summary.textContent = '读取中…'
  else summary.textContent = current.subagentError ? '读取失败，点击重试' : '读取中…'
}

async function loadSubagentState(current, { force = false } = {}) {
  if (!current || state.current !== current) return null
  if (current.subagentPromise && !force) return current.subagentPromise
  current.subagentLoading = true
  current.subagentError = ''
  renderSubagentSummary()
  current.subagentPromise = (async () => {
    try {
      const data = await api('/subagent-settings')
      if (state.current !== current) return null
      current.subagentSettings = data
      current.subagentError = ''
      return data
    } catch (error) {
      if (state.current === current) current.subagentError = error.message || '读取子智能体设置失败'
      return null
    } finally {
      if (state.current === current) {
        current.subagentLoading = false
        current.subagentPromise = null
        renderSubagentSummary()
        if (!$('#subagentSheet').hidden) populateSubagentSheet()
      }
    }
  })()
  return current.subagentPromise
}

function hideSubagentError() {
  const error = $('#subagentError')
  if (error) {
    error.hidden = true
    error.textContent = ''
  }
}

function showSubagentError(message) {
  const error = $('#subagentError')
  if (error) {
    error.textContent = message
    error.hidden = false
  }
}

function subagentModelCandidates(current) {
  const found = new Map()
  const groups = Array.isArray(current?.modelCatalog?.groups) ? current.modelCatalog.groups : []
  const ordered = []
  for (const group of groups) {
    const provider = typeof group?.id === 'string' ? group.id : ''
    if (!provider) continue
    for (const model of Array.isArray(group.models) ? group.models : []) {
      const modelId = typeof model?.id === 'string' ? model.id : ''
      if (!modelId) continue
      const key = `${provider}\0${modelId}`
      if (found.has(key)) continue
      const row = {
        key,
        provider,
        model: modelId,
        label: `${group.name || provider} / ${model.name || modelId}`,
        available: true,
      }
      found.set(key, row)
      ordered.push(row)
    }
  }
  const stored = current?.subagentSettings?.models?.values || {}
  const extras = [
    ...(Array.isArray(stored.allowedModels) ? stored.allowedModels : []),
    ...(stored.defaultModel ? [stored.defaultModel] : []),
  ]
  for (const route of extras) {
    const provider = typeof route?.provider === 'string' ? route.provider : ''
    const model = typeof route?.model === 'string' ? route.model : ''
    if (!provider || !model) continue
    const key = `${provider}\0${model}`
    if (found.has(key)) continue
    const row = { key, provider, model, label: `${provider} / ${model}`, available: false }
    found.set(key, row)
    ordered.push(row)
  }
  return ordered
}

function populateSubagentSheet() {
  const current = state.current
  const settings = current?.subagentSettings
  if (!current || !settings) return
  hideSubagentError()
  if (settings.limits) {
    const values = settings.limits.values || {}
    $('#subagentMaxDepth').value = String(values.maxDepth ?? '')
    $('#subagentMaxActive').value = String(values.maxActiveSubagents ?? '')
  }
  const models = settings.models?.values || {}
  $('#subagentModelsEnabled').checked = Boolean(models.enabled)
  const allowed = new Set((Array.isArray(models.allowedModels) ? models.allowedModels : [])
    .map(route => `${route.provider}\0${route.model}`))
  const candidates = subagentModelCandidates(current)
  const list = $('#subagentModelList')
  list.replaceChildren()
  const available = candidates.filter(candidate => candidate.available)
  if (available.length === 0) {
    const note = document.createElement('div')
    note.className = 'field-description'
    note.textContent = '模型目录暂时不可用；仍可编辑已保存的授权模型。'
    list.appendChild(note)
  }
  let lastGroup = ''
  for (const candidate of candidates) {
    const groupLabel = candidate.available ? candidate.label.split(' / ')[0] : '已保存的模型（当前不可用）'
    if (groupLabel !== lastGroup) {
      const heading = document.createElement('div')
      heading.className = 'subagent-model-group'
      heading.textContent = groupLabel
      list.appendChild(heading)
      lastGroup = groupLabel
    }
    const label = document.createElement('label')
    label.className = 'subagent-model-choice'
    const input = document.createElement('input')
    input.type = 'checkbox'
    input.dataset.provider = candidate.provider
    input.dataset.model = candidate.model
    input.checked = allowed.has(candidate.key)
    const text = document.createElement('span')
    text.textContent = candidate.label
    const small = document.createElement('small')
    small.textContent = `${candidate.provider} / ${candidate.model}`
    text.appendChild(small)
    label.append(input, text)
    list.appendChild(label)
  }
  const select = $('#subagentDefaultModel')
  select.replaceChildren()
  const same = document.createElement('option')
  same.value = ''
  same.textContent = '与父 Agent 相同'
  select.appendChild(same)
  const wantedDefault = models.defaultModel
  let selectedDefault = ''
  for (const candidate of candidates) {
    const option = document.createElement('option')
    option.value = JSON.stringify([candidate.provider, candidate.model])
    option.textContent = candidate.label
    select.appendChild(option)
    if (wantedDefault && wantedDefault.provider === candidate.provider && wantedDefault.model === candidate.model) {
      selectedDefault = option.value
    }
  }
  select.value = selectedDefault
  if (!current.modelCatalog) {
    const note = document.getElementById('subagentModelCatalogNote')
    if (note) note.hidden = false
  }
}

async function openSubagentSheet() {
  const current = state.current
  if (!current) return
  closeSheets()
  if (!current.modelCatalog) await loadModelState(current)
  if (state.current !== current) return
  if (!current.subagentSettings) await loadSubagentState(current)
  if (state.current !== current || !current.subagentSettings) {
    showToast(current.subagentError || '读取子智能体设置失败')
    return
  }
  openSheet('subagentSheet')
  populateSubagentSheet()
}

async function applySubagentSettings() {
  const current = state.current
  const settings = current?.subagentSettings
  if (!current || !settings) return
  const maxDepth = Number($('#subagentMaxDepth').value)
  const maxActiveSubagents = Number($('#subagentMaxActive').value)
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 0
    || !Number.isSafeInteger(maxActiveSubagents) || maxActiveSubagents < 1) {
    showSubagentError('最大递归深度须为不小于 0 的整数，并行上限须为不小于 1 的整数。')
    return
  }
  const allowedModels = [...document.querySelectorAll('#subagentModelList input[type="checkbox"]:checked')]
    .map(input => ({ provider: input.dataset.provider, model: input.dataset.model }))
  const enabled = Boolean($('#subagentModelsEnabled').checked)
  if (enabled && allowedModels.length === 0) {
    showSubagentError('启用子智能体自选模型前，至少选择一个允许的模型。')
    return
  }
  let defaultModel = null
  const selected = $('#subagentDefaultModel').value
  if (selected) {
    try {
      const [provider, model] = JSON.parse(selected)
      if (provider && model) defaultModel = { provider, model }
    } catch {}
  }
  const body = {}
  if (settings.limits) {
    body.limits = {
      maxDepth,
      maxActiveSubagents,
      revision: settings.limits.revision,
    }
  }
  if (settings.models) {
    body.models = {
      enabled,
      allowedModels,
      ...(defaultModel ? { defaultModel } : {}),
      revision: settings.models.revision,
    }
  }
  const button = $('#subagentApplyBtn')
  if (button) button.disabled = true
  hideSubagentError()
  try {
    const result = await api('/subagent-settings', { method: 'POST', body })
    if (state.current !== current) return
    current.subagentSettings = result
    closeSheets()
    renderSubagentSummary()
    showToast('子智能体设置已保存')
  } catch (error) {
    showSubagentError(error.message || '保存子智能体设置失败')
  } finally {
    if (button) button.disabled = false
  }
}

function updateHistoryLoader() {
  const loader = $('#historyLoader')
  const button = $('#historyLoadBtn')
  if (!loader || !button) return
  const current = state.current
  const show = Boolean(current && !current.terminalError && current.hasMore && current.oldestSeq != null)
  loader.hidden = !show
  if (!show) return
  button.disabled = Boolean(current.loadingOlder)
  button.textContent = current.loadingOlder ? '正在加载更早的消息…' : '加载更早的消息'
}

async function loadOlderMessages() {
  const current = state.current
  if (!current || current.loadingOlder || !current.hasMore || current.oldestSeq == null) return
  const transcript = $('#transcript')
  const previousHeight = transcript?.scrollHeight || 0
  const previousTop = transcript?.scrollTop || 0
  current.loadingOlder = true
  updateHistoryLoader()
  try {
    const data = await api(`/sessions/${encodeURIComponent(current.sessionId)}/history?beforeSeq=${encodeURIComponent(current.oldestSeq)}`)
    if (state.current !== current) return
    const oldEntries = current.entries
    const oldIds = new Set(oldEntries.map(entry => entry.id))
    const beforeLength = oldEntries.length
    const records = Array.isArray(data.records) ? data.records : []
    for (const event of records) mutateEvent(current, event, { historical: true })
    const added = current.entries.splice(beforeLength)
    const fresh = added.filter(entry => !oldIds.has(entry.id))
    current.entries = [...fresh, ...oldEntries]
    const seqs = records.map(record => Number(record?.seq)).filter(Number.isFinite)
    if (seqs.length > 0) current.oldestSeq = Math.min(current.oldestSeq, ...seqs)
    current.hasMore = Boolean(data.hasMore)
    if (transcript) {
      for (const cached of current.entryNodes.values()) cached.node.remove()
      current.entryNodes.clear()
      syncTranscript(current)
      transcript.scrollTop = Math.max(0, previousTop + (transcript.scrollHeight - previousHeight))
      updateScrollButton()
    }
    if (fresh.length === 0) showToast('再往前没有更多可显示的消息了')
  } catch (error) {
    showToast(error.message || '加载更早的消息失败')
  } finally {
    current.loadingOlder = false
    if (state.current === current) updateHistoryLoader()
  }
}

function updateChatStatus() {
  const current = state.current
  const bar = $('#chatStatus')
  if (!current || current.terminalError) {
    bar.hidden = true
    return
  }
  const texts = []
  const pending = new Set(current.pendingInput)
  if (pending.has('approval')) texts.push(pendingApprovalForCurrent() ? 'DSH 在等你审批（见下方）' : '需要你审批（请在电脑端确认）')
  if (pending.has('question')) texts.push(pendingQuestionForCurrent() ? 'DSH 在等你回答（见下方问题）' : 'DSH 正在等你回答（请在电脑端回答）')
  if (pending.has('other')) texts.push('DSH 需要你处理')
  bar.replaceChildren()
  if (texts.length === 0) {
    bar.hidden = true
    return
  }
  for (const text of texts) {
    const chip = document.createElement('span')
    chip.className = 'status-chip'
    chip.textContent = text
    bar.appendChild(chip)
  }
  bar.hidden = false
}

// ---------------------------------------------------------------------------
// Server -> timeline
// ---------------------------------------------------------------------------

function handleServerMessage(message, current) {
  if (state.current !== current) return
  switch (message.t) {
    case 'state':
      applyChatState(current, message)
      break
    case 'snapshot':
      handleSnapshot(message, current)
      break
    case 'event':
      if (message.event) handleLiveEvent(message.event, current)
      break
    case 'assistant-stream':
      if (message.frame) handleAssistantFrame(message.frame, current)
      break
    case 'stats':
      current.stats = message.stats && typeof message.stats === 'object' ? message.stats : null
      current.tokenUsage = message.usage && typeof message.usage === 'object' ? message.usage : null
      renderChatStats()
      break
    case 'context':
      current.contextPressure = message.contextPressure && typeof message.contextPressure === 'object' ? message.contextPressure : null
      current.contextBreakdown = message.contextBreakdown && typeof message.contextBreakdown === 'object' ? message.contextBreakdown : null
      renderChatStats()
      break
    case 'question-request':
      if (message.question && typeof message.question.id === 'string') {
        state.pendingQuestions.set(message.question.id, message.question)
        if (state.view === 'list' && state.bootstrapLoaded) renderSessionList()
        renderQuestionPanel()
        updateChatStatus()
        if (current.sessionId !== message.question.sessionId) {
          const summary = state.sessions.find(item => item.sessionId === message.question.sessionId)
          showToast(`「${sessionTitle(summary || {})}」有一个问题等你回答`)
        }
        const questionText = message.question.questions?.[0]?.question || '点开查看问题'
        void showLocalNotification({
          title: 'DSH 有问题等你回答',
          body: String(questionText).replace(/\s+/g, ' ').slice(0, 180),
          tag: `question:${message.question.id}`,
          url: `/#chat=${encodeURIComponent(message.question.sessionId)}`,
        })
      }
      break
    case 'question-resolved':
      if (typeof message.id === 'string') {
        state.pendingQuestions.delete(message.id)
        if (state.view === 'list' && state.bootstrapLoaded) renderSessionList()
        renderQuestionPanel()
        updateChatStatus()
      }
      break
    case 'approval-request':
      if (message.approval && typeof message.approval.id === 'string') {
        state.pendingApprovals.set(message.approval.id, message.approval)
        if (state.view === 'list' && state.bootstrapLoaded) renderSessionList()
        renderApprovalPanel()
        updateChatStatus()
        if (current.sessionId !== message.approval.sessionId) {
          const summary = state.sessions.find(item => item.sessionId === message.approval.sessionId)
          showToast(`「${sessionTitle(summary || {})}」有一个权限审批等你确认`)
        }
        const approvalText = message.approval.displayReason || message.approval.reason || '点开查看审批原因'
        void showLocalNotification({
          title: 'DSH 需要你的权限审批',
          body: `${message.approval.toolName || '工具'} · ${String(approvalText).replace(/\s+/g, ' ')}`.slice(0, 180),
          tag: `approval:${message.approval.id}`,
          url: `/#chat=${encodeURIComponent(message.approval.sessionId)}`,
        })
      }
      break
    case 'approval-resolved':
      if (typeof message.id === 'string') {
        state.pendingApprovals.delete(message.id)
        if (state.view === 'list' && state.bootstrapLoaded) renderSessionList()
        renderApprovalPanel()
        updateChatStatus()
      }
      break
    case 'error':
      if (message.code === 'session/not-found') {
        handleTerminalChatError(current, '会话不存在或已被移除')
        break
      }
      if (message.message) showToast(message.message)
      break
    default:
      break
  }
}

function handleTerminalChatError(current, message) {
  if (state.current !== current) return
  current.terminalError = message
  current.connection = 'error'
  closeSocket(current)
  updateConnectionBar()
  updateChatHeader()
  updateChatStatus()
  updateComposer()
  updateStreamingSlot()
  renderModelBar()
  renderChatStats()
  renderQueuePanel()
  renderQuestionPanel()
  renderApprovalPanel()
  updateHistoryLoader()
}

function resetTranscript() {
  const current = state.current
  const transcript = $('#transcript')
  const empty = document.createElement('div')
  empty.className = 'chat-empty'
  empty.innerHTML = '<div class="chat-empty-orb" aria-hidden="true">✦</div><h3>开始对话</h3><p>在下方输入第一条消息，DSH 会在这台电脑上开始工作。</p>'
  const slot = document.createElement('div')
  slot.id = 'streamingSlot'
  slot.className = 'streaming-slot'
  transcript.replaceChildren(empty, slot)
  current.emptyEl = empty
  current.streamingSlot = slot
  current.streamView = null
  current.entryNodes = new Map()
  current.entries = []
  current.toolCalls = new Map()
  current.commandEntries = new Map()
  current.stream = null
  $('#scrollBottomBtn').hidden = true
  const statsRow = $('#chatStats')
  if (statsRow) statsRow.hidden = true
}

function handleSnapshot(message, current) {
  const previousTitle = current.title
  current.title = typeof message.title === 'string' ? message.title : current.title
  if (!current.title && previousTitle) current.title = previousTitle
  if (message.header) {
    if (message.header.cwd) current.cwd = message.header.cwd
    current.createdAt = Number(message.header.createdAt) || 0
    current.agentPreset = message.header.agentPreset || ''
  }
  current.hasMore = Boolean(message.hasMore)
  const historySeqs = (Array.isArray(message.records) ? message.records : [])
    .map(record => Number(record?.seq))
    .filter(Number.isFinite)
  current.oldestSeq = historySeqs.length > 0 ? Math.min(...historySeqs) : null
  current.stats = message.stats && typeof message.stats === 'object' ? message.stats : null
  current.tokenUsage = message.usage && typeof message.usage === 'object' ? message.usage : null
  current.contextPressure = message.contextPressure && typeof message.contextPressure === 'object' ? message.contextPressure : null
  current.contextBreakdown = message.contextBreakdown && typeof message.contextBreakdown === 'object' ? message.contextBreakdown : null
  current.entries = []
  current.entryNodes = new Map()
  current.toolCalls = new Map()
  current.localSeq = 0
  current.stream = null
  current.streamView = null
  resetTranscript()
  for (const event of message.records ?? []) {
    mutateEvent(current, event, { historical: true })
  }
  if (message.assistantStream && message.assistantStream.attemptId) {
    current.stream = {
      attemptId: message.assistantStream.attemptId,
      text: message.assistantStream.text || '',
      reasoning: message.assistantStream.reasoning || '',
    }
  }
  current.loaded = true
  syncTranscript(current, { forceBottom: true })
  updateChatHeader()
  updateComposer()
  updateStreamingSlot()
  renderModelBar()
  renderChatStats()
  updateHistoryLoader()
  if (Array.isArray(message.pendingQuestions)) setPendingQuestions(message.pendingQuestions)
  if (Array.isArray(message.pendingApprovals)) {
    state.pendingApprovals = new Map(
      message.pendingApprovals
        .filter(approval => approval && typeof approval.id === 'string')
        .map(approval => [approval.id, approval]),
    )
  }
  renderQuestionPanel()
  renderApprovalPanel()
}

function handleLiveEvent(event, current) {
  const before = current.running
  mutateEvent(current, event, { historical: false })
  if (event.type === 'user' || event.type === 'assistant') {
    current.running = true
    void before
  }
  if (event.type === 'turn-end') {
    current.running = false
    current.stream = null
    const lastAssistant = [...(current.entries || [])].reverse().find(entry => entry.kind === 'assistant' && entry.text)
    const body = event.reasonKind === 'error'
      ? `执行出错：${event.errorMessage || '未知错误'}`.slice(0, 180)
      : lastAssistant?.text
        ? String(lastAssistant.text).replace(/\s+/g, ' ').trim().slice(0, 180)
        : '本轮执行已结束。'
    void showLocalNotification({
      title: current.title || 'DSH 回复完成',
      body,
      tag: `turn:${current.sessionId}`,
      url: `/#chat=${encodeURIComponent(current.sessionId)}`,
    })
  }
  if (event.type === 'title') updateChatHeader()
  syncTranscript(current, { forceBottom: event.type === 'user' })
  updateChatHeader()
  updateChatStatus()
  updateComposer()
  updateStreamingSlot()
  renderModelBar()
}

function newReasoningTranslationState() {
  return {
    translation: '',
    translationState: 'idle',
    translationError: '',
    translationProvider: '',
    translationTarget: '',
    reasoningView: 'original',
  }
}

function fileSignature(files) {
  return (Array.isArray(files) ? files : [])
    .map(file => `${String(file?.name || '')}:${Number(file?.bytes) || 0}`)
    .join('|')
}

function removeLocalEcho(current, text, images, files = []) {
  const index = current.entries.findIndex(entry => (
    entry.kind === 'user'
    && entry.local
    && entry.text === text
    && Number(entry.images || 0) === Number(images || 0)
    && fileSignature(entry.files) === fileSignature(files)
  ))
  if (index >= 0) current.entries.splice(index, 1)
}

function mutateEvent(current, event, { historical }) {
  if (!event || typeof event.type !== 'string') return
  const time = Number(event.time) || Date.now()
  switch (event.type) {
    case 'user': {
      const text = typeof event.text === 'string' ? event.text : ''
      const images = Number(event.images) || 0
      const files = Array.isArray(event.files) ? event.files : []
      if (!historical) removeLocalEcho(current, text, images, files)
      current.entries.push({
        kind: 'user',
        id: `u-${event.seq}`,
        text,
        images,
        files,
        time,
        version: 1,
      })
      break
    }
    case 'assistant': {
      const text = typeof event.text === 'string' ? event.text : ''
      const reasoning = typeof event.reasoning === 'string' ? event.reasoning : ''
      if (!historical) current.stream = null
      if (!text.trim()) {
        if (reasoning.trim()) {
          current.entries.push({
            kind: 'reasoning',
            id: `r-${event.seq}`,
            text: reasoning,
            time,
            version: 1,
            ...newReasoningTranslationState(),
          })
        }
        break
      }
      current.entries.push({
        kind: 'assistant',
        id: `a-${event.seq}`,
        text,
        reasoning,
        time,
        version: 1,
        ...newReasoningTranslationState(),
      })
      break
    }
    case 'attempt':
      if (!historical) current.stream = null
      break
    case 'tool-call': {
      const callId = String(event.callId || '')
      const entry = {
        kind: 'tool',
        id: `t-${event.seq}`,
        callId,
        name: String(event.name || 'tool'),
        detail: String(event.detail || ''),
        args: String(event.args || ''),
        status: 'pending',
        result: '',
        images: 0,
        time,
        version: 1,
      }
      if (callId) current.toolCalls.set(callId, entry)
      current.entries.push(entry)
      break
    }
    case 'tool-result': {
      const callId = String(event.callId || '')
      let entry = callId ? current.toolCalls.get(callId) : null
      if (!entry) {
        entry = {
          kind: 'tool',
          id: `tr-${event.seq}`,
          callId,
          name: '工具',
          detail: '',
          args: '',
          status: 'done',
          result: '',
          images: 0,
          time,
          version: 1,
        }
        if (callId) current.toolCalls.set(callId, entry)
        current.entries.push(entry)
      }
      entry.status = event.isError ? 'error' : 'done'
      entry.result = String(event.result || '')
      entry.images = Number(event.images) || 0
      entry.version += 1
      break
    }
    case 'turn-end': {
      const kind = String(event.reasonKind || 'completed')
      let label = ''
      let tone = ''
      if (kind === 'aborted') label = '本轮已停止'
      else if (kind === 'error') {
        label = `本轮出错${event.errorMessage ? `：${event.errorMessage}` : ''}`
        tone = 'danger'
      } else if (kind === 'blocked') {
        label = '本轮被阻止，请在电脑端检查权限或环境'
        tone = 'warning'
      } else if (kind === 'max-tokens') {
        label = '达到最大输出长度，回复可能被截断'
        tone = 'warning'
      } else if (kind === 'interrupted') label = '本轮被中断'
      if (label) {
        current.entries.push({
          kind: 'notice',
          id: `n-${event.seq}`,
          text: label,
          tone,
          time,
          version: 1,
        })
      }
      break
    }
    case 'title':
      if (typeof event.title === 'string' && event.title.trim()) current.title = event.title.trim()
      break
    case 'model': {
      const selection = normalizeSelection(event.selection)
      if (selection) current.modelSelection = selection
      break
    }
    case 'deliverables': {
      const files = (Array.isArray(event.files) ? event.files : [])
        .filter(file => file && typeof file.path === 'string' && file.path)
      if (files.length > 0) {
        current.entries.push({
          kind: 'deliverables',
          id: `deliverables-${event.seq}`,
          files,
          turn: Number(event.turn) || 0,
          time,
          version: 1,
        })
      }
      break
    }
    case 'command-run': {
      const commandId = String(event.commandId || '')
      let entry = current.commandEntries.get(commandId)
      if (!entry) {
        entry = {
          kind: 'command',
          id: `cmd-${commandId}`,
          commandId,
          name: String(event.name || 'command'),
          args: String(event.args || ''),
          status: 'pending',
          text: '',
          time,
          version: 1,
        }
        current.commandEntries.set(commandId, entry)
        current.entries.push(entry)
      } else {
        entry.name = String(event.name || entry.name)
        entry.args = String(event.args || '')
        entry.version += 1
      }
      break
    }
    case 'command-done': {
      const commandId = String(event.commandId || '')
      let entry = current.commandEntries.get(commandId)
      if (!entry) {
        entry = {
          kind: 'command',
          id: `cmd-${commandId}`,
          commandId,
          name: 'command',
          args: '',
          status: 'pending',
          text: '',
          time,
          version: 1,
        }
        current.commandEntries.set(commandId, entry)
        current.entries.push(entry)
      }
      entry.status = event.kind === 'error' ? 'error' : 'done'
      entry.text = typeof event.text === 'string' ? event.text : ''
      entry.version += 1
      break
    }
    case 'goal-round': {
      const round = Number(event.round) || 0
      current.entries.push({
        kind: 'notice',
        id: `gr-${event.seq}`,
        text: round > 0 ? `目标第 ${round} 轮开始` : '目标轮次开始',
        tone: 'goal',
        time,
        version: 1,
      })
      break
    }
    default:
      break
  }
}

function handleAssistantFrame(frame, current) {
  if (!frame) return
  if (frame.type === 'start') {
    if (frame.attemptId) {
      current.stream = { attemptId: frame.attemptId, text: '', reasoning: '' }
      current.streamView = null
      updateStreamingSlot()
    }
    return
  }
  if (frame.type === 'chunk') {
    const chunk = frame.chunk
    if (!chunk || !frame.attemptId) return
    if (!current.stream || current.stream.attemptId !== frame.attemptId) {
      // A reconnect baseline occasionally starts after the first chunk; adopt
      // the live attempt instead of dropping the suffix.
      if (current.stream && current.stream.attemptId) return
      current.stream = { attemptId: frame.attemptId, text: '', reasoning: '' }
    }
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
      current.stream.text += chunk.text
      updateStreamingSlot()
    } else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') {
      current.stream.reasoning += chunk.text
      updateStreamingSlot()
    }
    return
  }
  if (frame.type === 'end') {
    if (frame.outcomeKind === 'abandoned') {
      current.stream = null
      updateStreamingSlot()
    }
    // A committed end is followed by (or already accompanied by) a durable
    // assistant/message or assistant/attempt event; keep the text until then.
  }
}

// ---------------------------------------------------------------------------
// Rendering: timeline
// ---------------------------------------------------------------------------

function isNearBottom(transcript) {
  return transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 150
}

function scrollToBottom(transcript, smooth = false) {
  const top = transcript.scrollHeight
  if (smooth && typeof transcript.scrollTo === 'function') {
    try { transcript.scrollTo({ top, behavior: 'smooth' }); return } catch {}
  }
  transcript.scrollTop = top
}

const PROCESS_ENTRY_KINDS = new Set(['reasoning', 'tool'])

function groupProcessEntries(entries) {
  const display = []
  let group = null
  for (const entry of entries) {
    if (entry && PROCESS_ENTRY_KINDS.has(entry.kind)) {
      if (!group) {
        group = {
          kind: 'process',
          id: `process-${entry.id}`,
          items: [],
          time: entry.time,
          version: '',
        }
        display.push(group)
      }
      group.items.push(entry)
    } else {
      group = null
      if (entry) display.push(entry)
    }
  }
  for (const entry of display) {
    if (entry.kind === 'process') {
      entry.version = entry.items.map(item => `${item.id}:${item.version}`).join('|')
    }
  }
  return display
}

function processSummary(entry) {
  let reasoning = 0
  let tools = 0
  let commands = 0
  let pending = false
  let failed = false
  for (const item of entry.items || []) {
    if (item.kind === 'reasoning') reasoning += 1
    else if (item.kind === 'tool') {
      tools += 1
      if (item.status === 'pending') pending = true
      if (item.status === 'error') failed = true
    } else if (item.kind === 'command') {
      commands += 1
      if (item.status === 'pending') pending = true
      if (item.status === 'error') failed = true
    }
  }
  const parts = []
  if (reasoning > 0) parts.push(`思考 ${reasoning}`)
  if (tools > 0) parts.push(`工具 ${tools}`)
  if (commands > 0) parts.push(`命令 ${commands}`)
  if (pending) parts.push('执行中…')
  if (failed) parts.push('有失败')
  return parts.join(' · ')
}

function syncTranscript(current, { forceBottom = false } = {}) {
  const transcript = $('#transcript')
  if (!transcript || !current.streamingSlot) return
  const wasNearBottom = isNearBottom(transcript)
  const seen = new Set()
  const displayEntries = groupProcessEntries(current.entries)
  for (const entry of displayEntries) {
    seen.add(entry.id)
    const cached = current.entryNodes.get(entry.id)
    if (!cached) {
      const node = buildEntryNode(entry)
      current.streamingSlot.parentNode.insertBefore(node, current.streamingSlot)
      current.entryNodes.set(entry.id, { version: entry.version, node })
    } else if (cached.version !== entry.version) {
      const wasOpen = Boolean(cached.node.querySelector('details')?.open)
      const openReasoningIds = new Set()
      for (const details of cached.node.querySelectorAll('details[data-reasoning-id]')) {
        if (details.open) openReasoningIds.add(details.dataset.reasoningId)
      }
      const node = buildEntryNode(entry, { openDetails: wasOpen })
      // A live tool/step update rebuilds its whole process group. Restore any
      // nested reasoning rows the reader had open so a translation cannot
      // disappear just because the next tool event arrived.
      for (const details of node.querySelectorAll('details[data-reasoning-id]')) {
        if (openReasoningIds.has(details.dataset.reasoningId)) details.open = true
      }
      cached.node.replaceWith(node)
      current.entryNodes.set(entry.id, { version: entry.version, node })
    }
  }
  for (const [id, cached] of current.entryNodes) {
    if (!seen.has(id)) {
      cached.node.remove()
      current.entryNodes.delete(id)
    }
  }
  if (current.emptyEl) {
    current.emptyEl.hidden = current.entries.length > 0 || Boolean(current.running) || Boolean(current.stream && (current.stream.text || current.stream.reasoning))
  }
  if (forceBottom || wasNearBottom) scrollToBottom(transcript, false)
  updateScrollButton()
}

function updateScrollButton() {
  const transcript = $('#transcript')
  const button = $('#scrollBottomBtn')
  if (!transcript || !button) return
  const composer = document.querySelector('.composer')
  if (composer) button.style.bottom = `${composer.offsetHeight + 12}px`
  const distance = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight
  button.hidden = distance < 220
}

function chatTextToHtml(text) {
  return renderMarkdown(text, { baseDir: state.current?.cwd || '' })
}

const REASONING_PROVIDER_LABELS = {
  bing: 'Bing',
  google: 'Google',
  'deepseek-account': 'DeepSeek Account',
  'deepseek-official': 'DeepSeek 官方',
}

function reasoningDisplayText(entry) {
  if (entry.reasoningView === 'translation' && entry.translation) return entry.translation
  return entry.reasoning || entry.text || ''
}

function refreshReasoningBlockDom(details, entry) {
  if (!details || !entry) return
  const body = details.querySelector('.reasoning-body')
  if (body) body.textContent = reasoningDisplayText(entry)
  const toolbar = details.querySelector('.reasoning-toolbar')
  if (!toolbar) return
  toolbar.replaceChildren()
  const state = entry.translationState || 'idle'
  const addStatus = (text, isError = false) => {
    const status = document.createElement('span')
    status.className = `reasoning-status${isError ? ' is-error' : ''}`
    status.textContent = text
    if (isError) status.setAttribute('role', 'status')
    toolbar.appendChild(status)
  }
  const addButton = (text, action) => {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'reasoning-action'
    button.dataset.reasoningAction = action
    button.textContent = text
    toolbar.appendChild(button)
  }
  if (state === 'loading') {
    addStatus('正在翻译…')
  } else if (state === 'error') {
    addStatus(entry.translationError || '翻译失败', true)
    addButton('重试', 'retry')
  } else if (entry.translation) {
    addButton(entry.reasoningView === 'translation' ? '查看原文' : '查看译文', 'toggle')
    if (entry.reasoningView === 'translation') {
      const provider = REASONING_PROVIDER_LABELS[entry.translationProvider] || entry.translationProvider
      if (provider) addStatus(`由 ${provider} 翻译`)
    }
  } else {
    addButton('翻译', 'translate')
  }
}

function refreshReasoningNodes(entry) {
  if (!entry?.id) return
  for (const details of $$('#transcript details[data-reasoning-id]')) {
    if (details.dataset.reasoningId === entry.id) refreshReasoningBlockDom(details, entry)
  }
}

async function translateReasoningEntry(entry) {
  const current = state.current
  if (!current || !entry || entry.translationState === 'loading' || entry.translationState === 'done') return
  entry.translationState = 'loading'
  entry.translationError = ''
  refreshReasoningNodes(entry)
  try {
    // The phone UI is Chinese; mirror DSH's "auto follows the UI language"
    // rule instead of the device/browser locale (which may be en-US even when
    // the person is reading the Chinese interface).
    const language = (() => {
      try { return document.documentElement.lang || 'zh-CN' } catch { return 'zh-CN' }
    })()
    const result = await api('/translation', {
      method: 'POST',
      body: {
        sessionId: current.sessionId,
        text: entry.reasoning || entry.text || '',
        targetLanguage: language,
      },
    })
    if (!result || typeof result.translated !== 'string' || !result.translated.trim()) throw new Error('翻译服务没有返回内容')
    entry.translation = result.translated
    entry.translationState = 'done'
    entry.translationError = ''
    entry.translationProvider = typeof result.provider === 'string' ? result.provider : ''
    entry.translationTarget = typeof result.targetLanguage === 'string' ? result.targetLanguage : ''
    entry.reasoningView = 'translation'
  } catch (error) {
    entry.translationState = 'error'
    entry.translationError = error.message || '翻译失败'
  }
  refreshReasoningNodes(entry)
}

function buildReasoningBlock(entry, { step = false, open = false } = {}) {
  const details = document.createElement('details')
  details.className = step ? 'reasoning reasoning-step' : 'reasoning'
  details.dataset.reasoningId = entry.id || ''
  if (open) details.open = true
  const summary = document.createElement('summary')
  summary.textContent = '思考过程'
  const toolbar = document.createElement('div')
  toolbar.className = 'reasoning-toolbar'
  const body = document.createElement('div')
  body.className = 'reasoning-body'
  details.append(summary, toolbar, body)
  refreshReasoningBlockDom(details, entry)
  details.addEventListener('toggle', () => {
    if (details.open && entry.translationState === 'idle') void translateReasoningEntry(entry)
  })
  details.addEventListener('click', event => {
    const button = event.target.closest('[data-reasoning-action]')
    if (!button) return
    event.preventDefault()
    const action = button.dataset.reasoningAction
    if (action === 'toggle') {
      entry.reasoningView = entry.reasoningView === 'translation' ? 'original' : 'translation'
      refreshReasoningNodes(entry)
    } else if (action === 'retry') {
      entry.translationState = 'idle'
      entry.translationError = ''
      refreshReasoningNodes(entry)
      void translateReasoningEntry(entry)
    } else if (action === 'translate') {
      void translateReasoningEntry(entry)
    }
  })
  if (open && entry.translationState === 'idle') queueMicrotask(() => { if (details.isConnected && details.open) void translateReasoningEntry(entry) })
  return details
}

function buildEntryNode(entry, { openDetails = false } = {}) {
  const node = document.createElement('div')
  node.className = `entry ${entry.kind}`
  node.dataset.entryId = entry.id

  if (entry.kind === 'process') {
    const details = document.createElement('details')
    details.className = 'process-group'
    if (openDetails) details.open = true
    const summary = document.createElement('summary')
    const chevron = document.createElement('span')
    chevron.className = 'process-chevron'
    chevron.setAttribute('aria-hidden', 'true')
    chevron.textContent = '›'
    const label = document.createElement('span')
    label.className = 'process-title'
    label.textContent = '执行过程'
    const counts = document.createElement('span')
    counts.className = 'process-summary'
    counts.textContent = processSummary(entry)
    const hint = document.createElement('span')
    hint.className = 'process-hint'
    hint.textContent = '展开'
    summary.append(chevron, label, counts, hint)
    const body = document.createElement('div')
    body.className = 'process-body'
    for (const item of entry.items || []) body.appendChild(buildEntryNode(item))
    details.append(summary, body)
    node.appendChild(details)
    return node
  }

  if (entry.kind === 'user') {
    const bubble = document.createElement('div')
    bubble.className = 'bubble'
    const text = document.createElement('div')
    text.className = 'user-text'
    text.textContent = entry.text || '（图片）'
    bubble.appendChild(text)
    if (entry.images > 0) {
      const chip = document.createElement('div')
      chip.className = 'image-chip'
      chip.textContent = `图片 × ${entry.images}`
      bubble.appendChild(chip)
    }
    for (const file of entry.files || []) {
      if (!file?.name) continue
      const chip = document.createElement('div')
      chip.className = 'image-chip file-chip'
      chip.textContent = `${file.name}${file.bytes ? ` · ${fileBytesLabel(file.bytes)}` : ''}`
      bubble.appendChild(chip)
    }
    node.appendChild(bubble)
    if (entry.time) {
      const meta = document.createElement('div')
      meta.className = 'entry-meta'
      meta.textContent = formatClock(entry.time)
      node.appendChild(meta)
    }
    return node
  }

  if (entry.kind === 'reasoning') {
    node.appendChild(buildReasoningBlock(entry, { step: true, open: openDetails }))
    return node
  }

  if (entry.kind === 'assistant') {
    const bubble = document.createElement('div')
    bubble.className = 'bubble assistant-bubble'
    if (entry.reasoning) bubble.appendChild(buildReasoningBlock(entry))
    if (entry.text) {
      const text = document.createElement('div')
      text.className = 'md'
      text.innerHTML = chatTextToHtml(entry.text)
      bubble.appendChild(text)
    }
    node.appendChild(bubble)
    if (entry.time) {
      const meta = document.createElement('div')
      meta.className = 'entry-meta'
      meta.textContent = formatClock(entry.time)
      node.appendChild(meta)
    }
    return node
  }

  if (entry.kind === 'tool') {
    const label = TOOL_LABELS[entry.name] || entry.name || '工具'
    const detail = toolDetail(entry)
    const statusClass = entry.status === 'done' ? 'done' : entry.status === 'error' ? 'error' : 'pending'
    const pretty = prettyArgs(entry.args)
    const hasArgs = Boolean(pretty) && pretty !== '{}'
    let body = ''
    if (hasArgs) {
      body += `<div><div class="tool-section-label">参数</div><pre class="tool-pre">${esc(pretty)}</pre></div>`
    }
    if (entry.status === 'pending') {
      body += '<div class="tool-pending-text">正在执行…</div>'
    } else {
      const emptyLabel = entry.status === 'error' ? '工具执行失败' : '（无文本输出）'
      const result = entry.result || emptyLabel
      const extra = entry.images > 0 ? `\n\n（另有 ${entry.images} 张图片结果）` : ''
      body += `<div><div class="tool-section-label">${entry.status === 'error' ? '错误' : '输出'}</div><pre class="tool-pre">${esc(result + extra)}</pre></div>`
    }
    const open = openDetails ? ' open' : ''
    node.classList.add('tool')
    node.innerHTML = `
      <details class="tool-card"${open}>
        <summary>
          <span class="tool-status ${statusClass}" aria-hidden="true"></span>
          <span class="tool-name">${esc(label)}</span>
          <span class="tool-detail">${esc(detail)}</span>
          <span class="tool-chevron" aria-hidden="true">›</span>
        </summary>
        <div class="tool-body">${body}</div>
      </details>
    `
    return node
  }

  if (entry.kind === 'deliverables') {
    const label = document.createElement('div')
    label.className = 'deliverables-label'
    label.textContent = 'DSH 发送的文件'
    node.appendChild(label)
    for (const file of entry.files || []) {
      if (!file?.path) continue
      const name = basename(file.path)
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'deliverable-card'
      button.dataset.filePath = file.path
      button.dataset.fileName = name
      if (file.description) button.dataset.fileDescription = file.description
      const icon = document.createElement('span')
      icon.className = 'deliverable-icon'
      icon.textContent = fileKindTag(fileExtensionOf(name))
      const info = document.createElement('span')
      info.className = 'deliverable-info'
      const title = document.createElement('span')
      title.className = 'deliverable-name'
      title.textContent = name
      info.appendChild(title)
      if (file.description) {
        const description = document.createElement('span')
        description.className = 'deliverable-desc'
        description.textContent = file.description
        info.appendChild(description)
      }
      const action = document.createElement('span')
      action.className = 'deliverable-action'
      action.textContent = '打开'
      button.append(icon, info, action)
      node.appendChild(button)
    }
    return node
  }

  if (entry.kind === 'command') {
    const pending = entry.status === 'pending'
    const failed = entry.status === 'error'
    const args = String(entry.args || '').trim()
    const status = pending ? '执行中…' : failed ? '失败' : '完成'
    const output = entry.text
      ? `<div class="command-output">${esc(entry.text)}</div>`
      : pending ? '<div class="command-pending">正在执行…</div>' : ''
    node.innerHTML = `
      <div class="command-card${failed ? ' is-error' : pending ? ' is-pending' : ''}">
        <div class="command-card-head">
          <span class="command-name">/${esc(entry.name || 'command')}</span>
          ${args ? `<span class="command-args">${esc(args)}</span>` : ''}
          <span class="command-state">${esc(status)}</span>
        </div>
        ${output}
      </div>
    `
    return node
  }

  if (entry.kind === 'notice') {
    const pill = document.createElement('div')
    pill.className = 'notice-pill'
    pill.textContent = entry.text
    if (entry.tone) node.classList.add(entry.tone)
    node.appendChild(pill)
    return node
  }

  return node
}

function toolDetail(entry) {
  if (entry.detail) return shorten(entry.detail, 160)
  const parsed = parseArgs(entry.args)
  if (parsed && typeof parsed === 'object') {
    const preferred = [
      'command', 'cmd', 'file_path', 'path', 'pattern', 'query', 'url',
      'objective', 'title', 'description', 'prompt', 'skill', 'name', 'glob',
    ]
    for (const key of preferred) {
      if (typeof parsed[key] === 'string' && parsed[key].trim()) {
        return shorten(parsed[key].replace(/\s+/g, ' ').trim(), 160)
      }
    }
    for (const value of Object.values(parsed)) {
      if (typeof value === 'string' && value.trim()) return shorten(value.replace(/\s+/g, ' ').trim(), 160)
    }
  }
  const compact = String(entry.args || '').replace(/\s+/g, ' ').trim()
  if (compact) return shorten(compact, 160)
  return entry.status === 'pending' ? '正在执行…' : ''
}

function shorten(text, max) {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

function parseArgs(args) {
  try {
    const value = JSON.parse(args)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

function prettyArgs(args) {
  if (!args) return ''
  const parsed = parseArgs(args)
  const text = parsed ? JSON.stringify(parsed, null, 2) : String(args)
  return text.length > 7000 ? `${text.slice(0, 6999)}…` : text
}

function updateStreamingSlot() {
  const current = state.current
  if (!current || !current.streamingSlot) return
  const transcript = $('#transcript')
  const slot = current.streamingSlot
  const stream = current.stream
  const text = stream?.text || ''
  const reasoning = stream?.reasoning || ''
  const running = Boolean(current.running)
  const hasStream = Boolean(stream && (stream.attemptId || text || reasoning))

  if (!text && !reasoning && !running) {
    if (slot.firstChild) slot.replaceChildren()
    current.streamView = null
    if (current.emptyEl) {
      current.emptyEl.hidden = current.entries.length > 0
    }
    updateScrollButton()
    return
  }

  if (current.emptyEl) current.emptyEl.hidden = true

  if (text || reasoning) {
    let view = current.streamView
    const needsRebuild = !view || !view.wrap.isConnected
      || Boolean(view.reasoningBody) !== Boolean(reasoning)
    if (needsRebuild) {
      const reasoningHtml = reasoning
        ? '<details class="reasoning streaming-reasoning" open><summary>思考过程</summary><div class="reasoning-body streaming-reasoning-body"></div></details>'
        : ''
      slot.innerHTML = `<div class="entry assistant streaming"><div class="bubble assistant-bubble">${reasoningHtml}<div class="md streaming-text"></div><span class="stream-cursor"${text ? '' : ' hidden'}></span></div></div>`
      view = {
        wrap: slot.firstElementChild,
        reasoningBody: slot.querySelector('.streaming-reasoning-body'),
        textEl: slot.querySelector('.streaming-text'),
        cursorEl: slot.querySelector('.stream-cursor'),
      }
      current.streamView = view
    }
    if (view.reasoningBody && view.reasoningBody.textContent !== reasoning) {
      view.reasoningBody.textContent = reasoning
    }
    if (view.textEl && view.textEl.textContent !== text) view.textEl.textContent = text
    if (view.cursorEl) view.cursorEl.hidden = !text
  } else {
    if (!slot.querySelector('.assistant-waiting')) {
      slot.innerHTML = '<div class="assistant-waiting"><span class="typing-dots" aria-hidden="true"><i></i><i></i><i></i></span><span>DSH 正在思考…</span></div>'
    }
    current.streamView = null
  }

  if (hasStream || running) {
    if (isNearBottom(transcript)) scrollToBottom(transcript, false)
  }
  updateScrollButton()
}

// ---------------------------------------------------------------------------
// Safe markdown rendering
// ---------------------------------------------------------------------------

function decodeMarkdownTarget(value) {
  return String(value ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
}

function dirnameOfPath(value) {
  const text = String(value || '').replace(/\\/g, '/')
  const index = text.lastIndexOf('/')
  return index > 0 ? text.slice(0, index) : (index === 0 ? '/' : '')
}

function resolveLocalMarkdownPath(target, baseDir) {
  if (!baseDir || !target) return null
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//') || target.startsWith('#')) return null
  const clean = target.split('#')[0].split('?')[0]
  if (!clean) return null
  const parts = String(baseDir).replace(/\/+$/, '').split('/')
  for (const segment of clean.split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') { if (parts.length > 1) parts.pop(); continue }
    parts.push(segment)
  }
  return parts.join('/') || '/'
}

function localMarkdownLink(label, rawTarget, options = {}) {
  let target = decodeMarkdownTarget(rawTarget).trim()
  if (target.startsWith('file://')) {
    try {
      const parsed = new URL(target)
      target = decodeURIComponent(parsed.pathname)
    } catch { return null }
  }
  if (!target.startsWith('/') && !target.startsWith('~/')) {
    target = resolveLocalMarkdownPath(target, options?.baseDir)
    if (!target) return null
  }
  target = target.replace(/#L\d+(?:-L\d+)?$/i, '')
  if (!target) return null
  return `<a href="#" class="local-file-link" data-file-path="${esc(target)}">${label}</a>`
}

function inlineMarkdown(line, options = {}) {
  let value = line
  value = value.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (match, label, url) => {
    return `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`
  })
  // DSH's file guidance uses absolute-path Markdown links/images, often
  // wrapped in angle brackets for names with spaces. Turn those into in-app previews.
  value = value.replace(/!\[([^\]]*)\]\(&lt;([^\n]+?)&gt;\)/g, (match, alt, target) => {
    return localMarkdownLink(alt ? `图片：${alt}` : '查看图片', target, options) || match
  })
  value = value.replace(/!\[([^\]]*)\]\(([^()\s]+)\)/g, (match, alt, target) => {
    return localMarkdownLink(alt ? `图片：${alt}` : '查看图片', target, options) || match
  })
  value = value.replace(/(?<!!)\[([^\]]+)\]\(&lt;([^\n]+?)&gt;\)/g, (match, label, target) => {
    return localMarkdownLink(label, target, options) || match
  })
  value = value.replace(/(?<!!)\[([^\]]+)\]\(([^()\s]+)\)/g, (match, label, target) => {
    return localMarkdownLink(label, target, options) || match
  })
  value = value.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
  value = value.replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
  value = value.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
  return value
}

function splitMarkdownTableRow(line) {
  let text = String(line || '').trim()
  if (text.startsWith('|')) text = text.slice(1)
  if (text.endsWith('|')) text = text.slice(0, -1)
  return text.split('|').map(cell => cell.trim())
}

function markdownTableAlignments(line) {
  const trimmed = String(line || '').trim()
  if (!trimmed.includes('|')) return null
  const cells = splitMarkdownTableRow(trimmed)
  if (cells.length === 0) return null
  const alignments = []
  for (const cell of cells) {
    if (!/^:?-{3,}:?$/.test(cell)) return null
    const left = cell.startsWith(':')
    const right = cell.endsWith(':')
    alignments.push(left && right ? 'center' : left ? 'left' : right ? 'right' : '')
  }
  return alignments
}

function renderMarkdownTable(headers, alignments, rows, options) {
  const alignAttr = index => alignments[index] ? ` style="text-align:${alignments[index]}"` : ''
  let html = '<div class="md-table-wrap"><table class="md-table"><thead><tr>'
  html += headers.map((cell, index) => `<th${alignAttr(index)}>${inlineMarkdown(cell, options)}</th>`).join('')
  html += '</tr></thead><tbody>'
  for (const row of rows) {
    const cells = row.slice(0, headers.length)
    while (cells.length < headers.length) cells.push('')
    html += '<tr>' + cells.map((cell, index) => `<td${alignAttr(index)}>${inlineMarkdown(cell, options)}</td>`).join('') + '</tr>'
  }
  html += '</tbody></table></div>'
  return html
}

function renderMarkdown(input, options = {}) {
  let source = String(input ?? '').replace(/\r\n?/g, '\n')
  const blocks = []
  source = source.replace(/```([^\n`]*)\n([\s\S]*?)```/g, (match, language, code) => {
    const value = code.replace(/\n$/, '')
    blocks.push(`<pre class="code"><code>${esc(value)}</code></pre>`)
    void language
    return `\u0000B${blocks.length - 1}\u0000`
  })
  source = esc(source)
  const inline = []
  source = source.replace(/`([^`\n]+)`/g, (match, code) => {
    inline.push(`<code>${code}</code>`)
    return `\u0000I${inline.length - 1}\u0000`
  })
  const lines = source.split('\n')
  let html = ''
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex]
    const block = line.match(/^\u0000B(\d+)\u0000$/)
    if (block) {
      html += blocks[Number(block[1])] ?? ''
      continue
    }
    if (!line.trim()) {
      html += '<div class="md-gap"></div>'
      continue
    }
    if (line.includes('|') && lineIndex + 1 < lines.length) {
      const alignments = markdownTableAlignments(lines[lineIndex + 1])
      if (alignments) {
        const headers = splitMarkdownTableRow(line)
        if (headers.length === alignments.length) {
          const rows = []
          let cursor = lineIndex + 2
          while (cursor < lines.length && lines[cursor].trim() && lines[cursor].includes('|') && !/^\u0000B\d+\u0000$/.test(lines[cursor])) {
            rows.push(splitMarkdownTableRow(lines[cursor]))
            cursor += 1
          }
          html += renderMarkdownTable(headers, alignments, rows, options)
          lineIndex = cursor - 1
          continue
        }
      }
    }
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(line.trim())) {
      html += '<div class="md-hr" role="separator"></div>'
      continue
    }
    const heading = line.match(/^(#{1,6})\s+(.*)$/)
    if (heading) {
      const level = Math.min(3, heading[1].length)
      html += `<div class="md-heading md-h${level}">${inlineMarkdown(heading[2], options)}</div>`
      continue
    }
    const quote = line.match(/^&gt;\s?(.*)$/)
    if (quote) {
      html += `<div class="md-quote">${inlineMarkdown(quote[1], options)}</div>`
      continue
    }
    const unordered = line.match(/^\s*[-*+]\s+(.*)$/)
    if (unordered) {
      const task = unordered[1].match(/^\[([ xX])\]\s+(.*)$/)
      if (task) {
        const checked = task[1].trim() !== ''
        html += `<div class="md-li md-task"><span class="md-task-box" aria-hidden="true">${checked ? '☑' : '☐'}</span><span>${inlineMarkdown(task[2], options)}</span></div>`
      } else {
        html += `<div class="md-li">• ${inlineMarkdown(unordered[1], options)}</div>`
      }
      continue
    }
    const ordered = line.match(/^\s*(\d+)[.)]\s+(.*)$/)
    if (ordered) {
      html += `<div class="md-li">${ordered[1]}. ${inlineMarkdown(ordered[2], options)}</div>`
      continue
    }
    html += `<div class="md-p">${inlineMarkdown(line, options)}</div>`
  }
  html = html.replace(/\u0000I(\d+)\u0000/g, (match, index) => inline[Number(index)] ?? '')
  html = html.replace(/\u0000B(\d+)\u0000/g, (match, index) => blocks[Number(index)] ?? '')
  return html
}

// ---------------------------------------------------------------------------
// File previews (deliverables, links, images, PDF, Office, text, media, HTML)
// ---------------------------------------------------------------------------

const FILE_PREVIEW_TEXT_LIMIT = 2 * 1024 * 1024
let pdfjsPromise = null
const FILE_ZOOM_MIN = 0.5
const FILE_ZOOM_MAX = 4
const FILE_ZOOM_STEP = 0.25
const FILE_ZOOMABLE_KINDS = new Set(['image', 'pdf', 'office', 'text', 'markdown', 'table'])
const FILE_COPYABLE_KINDS = new Set(['pdf', 'office', 'text', 'markdown', 'table'])

const fileViewer = {
  token: 0,
  sessionId: null,
  path: null,
  name: '',
  info: null,
  loadingTask: null,
  pdfDoc: null,
  observer: null,
  renderTasks: new Set(),
  zoom: 1,
  zoomable: false,
  pinch: null,
  rawText: '',
  extractedText: '',
  markdownMode: 'rendered',
  markdownNode: null,
}

function fileExtensionOf(name) {
  const value = String(name || '')
  const dot = value.lastIndexOf('.')
  return dot >= 0 ? value.slice(dot + 1).toLowerCase() : ''
}

function fileKindTag(extension) {
  const ext = String(extension || '').toLowerCase()
  const tags = {
    doc: 'DOC', docx: 'DOC', xls: 'XLS', xlsx: 'XLS', ppt: 'PPT', pptx: 'PPT', pdf: 'PDF',
    csv: 'CSV', tsv: 'TSV', md: 'MD', markdown: 'MD', mdx: 'MD', json: 'JSON', jsonl: 'JSONL',
    xml: 'XML', urdf: 'URDF', html: 'HTML', htm: 'HTML', mp4: 'MP4', webm: 'WEBM', mov: 'MOV',
    mp3: 'MP3', wav: 'WAV', m4a: 'M4A', flac: 'FLAC', png: 'PNG', jpg: 'JPG', jpeg: 'JPG',
    gif: 'GIF', webp: 'WEBP', svg: 'SVG', zip: 'ZIP', tar: 'TAR', gz: 'GZ', txt: 'TXT', log: 'LOG',
    py: 'PY', js: 'JS', ts: 'TS', tsx: 'TSX', jsx: 'JSX', html5: 'HTML',
  }
  return tags[ext] || (ext ? ext.slice(0, 4).toUpperCase() : 'FILE')
}

function fileBytesLabel(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return ''
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(1)} GB`
}

function fileRouteUrl(sessionId, action, path, download = false) {
  const query = new URLSearchParams({ path: String(path ?? '') })
  if (download) query.set('download', '1')
  return `/api/sessions/${encodeURIComponent(sessionId)}/${action}?${query.toString()}`
}

async function fileResponseError(response, fallback) {
  let message = fallback
  try {
    const data = await response.json()
    if (data?.error?.message) message = data.error.message
  } catch {}
  const error = new Error(message)
  error.status = response.status
  return error
}

function fileNote(text) {
  const note = document.createElement('div')
  note.className = 'file-note'
  note.textContent = text
  return note
}

function updateFileZoomUi() {
  const bar = $('#fileZoomBar')
  if (!bar) return
  bar.hidden = !fileViewer.zoomable || Boolean($('#fileViewer')?.hidden)
  const value = $('#fileZoomValue')
  if (value) value.textContent = `${Math.round(fileViewer.zoom * 100)}%`
  const body = $('#fileViewerBody')
  if (body) body.classList.toggle('is-zoomed', fileViewer.zoomable && fileViewer.zoom > 1.0001)
  const zoomOut = $('#fileZoomOut')
  const zoomIn = $('#fileZoomIn')
  if (zoomOut) zoomOut.disabled = !fileViewer.zoomable || fileViewer.zoom <= FILE_ZOOM_MIN + 0.0001
  if (zoomIn) zoomIn.disabled = !fileViewer.zoomable || fileViewer.zoom >= FILE_ZOOM_MAX - 0.0001
  const copy = $('#fileCopyTextBtn')
  const canCopy = fileViewer.zoomable && FILE_COPYABLE_KINDS.has(fileViewer.info?.kind)
  if (copy) copy.hidden = !canCopy
  const markdownToggle = $('#fileMarkdownToggleBtn')
  const canToggleMarkdown = fileViewer.zoomable && fileViewer.info?.kind === 'markdown' && fileViewer.markdownNode !== null
  if (markdownToggle) {
    markdownToggle.hidden = !canToggleMarkdown
    markdownToggle.textContent = fileViewer.markdownMode === 'source' ? '查看渲染' : '查看源码'
    markdownToggle.setAttribute('aria-pressed', fileViewer.markdownMode === 'source' ? 'true' : 'false')
  }
  if (bar) bar.classList.toggle('has-copy', canCopy || canToggleMarkdown)
}

function refreshFileZoom() {
  const body = $('#fileViewerBody')
  if (!body) return
  body.classList.toggle('is-zoomable', fileViewer.zoomable)
  if (fileViewer.zoomable) body.style.setProperty('--file-zoom', String(fileViewer.zoom))
  else body.style.removeProperty('--file-zoom')
  updateFileZoomUi()
}

function setFileZoom(value, anchorX, anchorY) {
  if (!fileViewer.zoomable) return
  const body = $('#fileViewerBody')
  if (!body) return
  const next = Math.min(FILE_ZOOM_MAX, Math.max(FILE_ZOOM_MIN, Math.round(value * 100) / 100))
  if (Math.abs(next - fileViewer.zoom) < 0.001) return
  const previous = fileViewer.zoom
  const x = Number.isFinite(anchorX) ? anchorX : body.clientWidth / 2
  const y = Number.isFinite(anchorY) ? anchorY : body.clientHeight / 2
  const scrollLeft = body.scrollLeft
  const scrollTop = body.scrollTop
  fileViewer.zoom = next
  body.style.setProperty('--file-zoom', String(next))
  updateFileZoomUi()
  const ratio = next / previous
  body.scrollLeft = Math.max(0, (scrollLeft + x) * ratio - x)
  body.scrollTop = Math.max(0, (scrollTop + y) * ratio - y)
}

async function extractPdfText() {
  const pdf = fileViewer.pdfDoc
  if (!pdf) return ''
  const pages = []
  for (let number = 1; number <= (Number(pdf.numPages) || 0); number += 1) {
    const page = await pdf.getPage(number)
    const content = await page.getTextContent()
    let line = ''
    const lines = []
    for (const item of content.items || []) {
      if (typeof item?.str !== 'string') continue
      line += item.str
      if (item.hasEOL) {
        lines.push(line.trimEnd())
        line = ''
      }
    }
    if (line.trim()) lines.push(line.trimEnd())
    if (lines.length > 0) pages.push(lines.join('\n'))
  }
  return pages.join('\n\n')
}

function copyTextFallback(text) {
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.top = '0'
  area.style.left = '-9999px'
  document.body.appendChild(area)
  area.focus()
  area.select()
  let ok = false
  try { ok = document.execCommand('copy') } finally { area.remove() }
  if (!ok) throw new Error('复制失败，请长按文本选择复制')
}

async function copyFileText() {
  const button = $('#fileCopyTextBtn')
  if (!button || button.disabled) return
  const original = button.textContent
  button.disabled = true
  button.textContent = '读取中…'
  try {
    let text = fileViewer.extractedText
    if (!text) {
      if (fileViewer.info?.kind === 'pdf' || fileViewer.info?.kind === 'office') {
        text = await extractPdfText()
      } else {
        text = fileViewer.rawText
      }
      if (!text || !text.trim()) {
        showToast('这个文件没有可复制的文字（可能是扫描件）')
        return
      }
      fileViewer.extractedText = text
    }
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable')
      await navigator.clipboard.writeText(text)
    } catch {
      copyTextFallback(text)
    }
    showToast(`已复制全文 ${text.length} 个字符`)
  } catch (error) {
    showToast(error.message || '复制失败')
  } finally {
    button.disabled = false
    button.textContent = original
  }
}

function invalidateFilePreview() {
  fileViewer.token += 1
  fileViewer.zoom = 1
  fileViewer.zoomable = false
  fileViewer.pinch = null
  fileViewer.rawText = ''
  fileViewer.extractedText = ''
  fileViewer.markdownMode = 'rendered'
  fileViewer.markdownNode = null
  refreshFileZoom()
  if (fileViewer.observer) {
    try { fileViewer.observer.disconnect() } catch {}
    fileViewer.observer = null
  }
  for (const task of fileViewer.renderTasks) {
    try { task.cancel() } catch {}
  }
  fileViewer.renderTasks.clear()
  try { fileViewer.loadingTask?.destroy() } catch {}
  fileViewer.loadingTask = null
  try { fileViewer.pdfDoc?.destroy() } catch {}
  fileViewer.pdfDoc = null
  fileViewer.info = null
}

function showFileViewerError(message) {
  const body = $('#fileViewerBody')
  if (!body) return
  body.className = 'file-viewer-body'
  body.innerHTML = `<div class="file-error"><strong>无法在线预览</strong><span>${esc(message || '读取文件失败')}</span><span>可以在右上角下载原文件。</span></div>`
}

function closeFileViewer() {
  invalidateFilePreview()
  fileViewer.sessionId = null
  fileViewer.path = null
  fileViewer.name = ''
  document.body.classList.remove('file-viewer-open')
  const viewer = $('#fileViewer')
  if (viewer) viewer.hidden = true
  const body = $('#fileViewerBody')
  if (body) {
    body.className = 'file-viewer-body'
    body.replaceChildren()
  }
  for (const id of ['fileOpenTabBtn', 'fileDownloadBtn']) {
    const anchor = $(`#${id}`)
    if (anchor) {
      anchor.hidden = true
      anchor.removeAttribute('href')
    }
  }
}

function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import('/pdfjs/pdf.min.mjs').then(pdfjs => {
      pdfjs.GlobalWorkerOptions.workerSrc = '/pdfjs/pdf.worker.min.mjs'
      return pdfjs
    }).catch(error => {
      pdfjsPromise = null
      throw new Error(`PDF 渲染组件加载失败：${error.message || error}`)
    })
  }
  return pdfjsPromise
}

function readTextPreview(token, sessionId, info) {
  return (async () => {
    const headers = {}
    const bytes = Number(info.bytes)
    if (Number.isFinite(bytes) && bytes > 0) headers.Range = `bytes=0-${FILE_PREVIEW_TEXT_LIMIT - 1}`
    const response = await fetch(fileRouteUrl(sessionId, 'file', info.path), { headers })
    if (!response.ok) throw await fileResponseError(response, '读取文件内容失败')
    const buffer = await response.arrayBuffer()
    if (token !== fileViewer.token) return null
    return {
      text: new TextDecoder('utf-8').decode(buffer),
      truncated: Number.isFinite(bytes) ? bytes > buffer.byteLength : buffer.byteLength >= FILE_PREVIEW_TEXT_LIMIT,
    }
  })()
}

function parseDelimitedRows(text, delimiter) {
  const rows = []
  let row = []
  let field = ''
  let quoted = false
  const source = String(text ?? '')
  for (let index = 0; index < source.length; index += 1) {
    const ch = source[index]
    if (quoted) {
      if (ch === '"') {
        if (source[index + 1] === '"') { field += '"'; index += 1 }
        else quoted = false
      } else field += ch
    } else if (ch === '"' && field === '') quoted = true
    else if (ch === delimiter) { row.push(field); field = '' }
    else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = '' }
    else if (ch !== '\r') field += ch
  }
  if (field.length > 0 || row.length > 0) { row.push(field); rows.push(row) }
  return rows.filter(cells => cells.some(cell => cell.trim() !== ''))
}

function renderDelimitedTable(text, extension, alreadyTruncated) {
  const delimiter = extension === 'tsv' ? '\t' : ','
  const rows = parseDelimitedRows(text, delimiter)
  const fragment = document.createDocumentFragment()
  if (alreadyTruncated) fragment.appendChild(fileNote('仅预览文件开头的一部分，完整内容请下载查看。'))
  if (rows.length === 0) {
    fragment.appendChild(fileNote('文件里没有可显示的表格数据。'))
    return fragment
  }
  const maxRows = 400
  const maxCols = 40
  const originalCols = rows.reduce((max, cells) => Math.max(max, cells.length), 0)
  const colCount = Math.min(originalCols, maxCols)
  const shownRows = rows.slice(0, maxRows + 1)
  const wrap = document.createElement('div')
  wrap.className = 'file-table-wrap'
  const table = document.createElement('table')
  table.className = 'file-table'
  const thead = document.createElement('thead')
  const headRow = document.createElement('tr')
  for (let col = 0; col < colCount; col += 1) {
    const th = document.createElement('th')
    th.textContent = rows[0][col] ?? ''
    headRow.appendChild(th)
  }
  thead.appendChild(headRow)
  table.appendChild(thead)
  const tbody = document.createElement('tbody')
  for (let rowIndex = 1; rowIndex < shownRows.length; rowIndex += 1) {
    const tr = document.createElement('tr')
    for (let col = 0; col < colCount; col += 1) {
      const td = document.createElement('td')
      td.textContent = shownRows[rowIndex][col] ?? ''
      tr.appendChild(td)
    }
    tbody.appendChild(tr)
  }
  table.appendChild(tbody)
  wrap.appendChild(table)
  fragment.appendChild(wrap)
  if (rows.length - 1 > maxRows || originalCols > maxCols) {
    const notes = []
    if (rows.length - 1 > maxRows) notes.push(`只显示前 ${maxRows} 行（共 ${rows.length - 1} 行数据）`)
    if (originalCols > maxCols) notes.push(`只显示前 ${maxCols} 列（共 ${originalCols} 列）`)
    fragment.appendChild(fileNote(`${notes.join('；')}。完整内容请下载查看。`))
  }
  return fragment
}

function renderPdfPage(token, pdf, pageNumber, holder) {
  if (token !== fileViewer.token) return
  const pagePromise = pdf.getPage(pageNumber).then(async page => {
    if (token !== fileViewer.token) return
    const baseViewport = page.getViewport({ scale: 1 })
    const width = Math.max(240, holder.clientWidth || (document.documentElement.clientWidth - 24))
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const viewport = page.getViewport({ scale: (width * dpr) / baseViewport.width })
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.floor(viewport.width))
    canvas.height = Math.max(1, Math.floor(viewport.height))
    canvas.style.width = '100%'
    canvas.style.height = 'auto'
    const context = canvas.getContext('2d', { alpha: false })
    if (!context) throw new Error('无法创建画布')
    const task = page.render({ canvas, canvasContext: context, viewport })
    fileViewer.renderTasks.add(task)
    try {
      await task.promise
    } finally {
      fileViewer.renderTasks.delete(task)
    }
    if (token !== fileViewer.token) return

    // PDF pages are canvas pixels. Layer pdf.js's real text over them so the
    // phone can long-press / select / copy the document text.
    let textLayerDiv = null
    try {
      const pdfjs = await loadPdfjs()
      if (token !== fileViewer.token) return
      const textViewport = page.getViewport({ scale: width / baseViewport.width })
      textLayerDiv = document.createElement('div')
      textLayerDiv.className = 'textLayer'
      holder.style.setProperty('--scale-factor', String(textViewport.scale))
      const textLayer = new pdfjs.TextLayer({
        textContentSource: page.streamTextContent(),
        container: textLayerDiv,
        viewport: textViewport,
      })
      await textLayer.render()
      if (token !== fileViewer.token) {
        try { textLayer.cancel() } catch {}
        return
      }
    } catch (error) {
      if (token === fileViewer.token) console.warn('PDF text layer failed', error)
      textLayerDiv = null
    }
    if (token !== fileViewer.token) return
    holder.replaceChildren(canvas, ...(textLayerDiv ? [textLayerDiv] : []))
  })
  pagePromise.catch(error => {
    if (token !== fileViewer.token) return
    holder.innerHTML = `<div class="pdf-page-error">第 ${pageNumber} 页渲染失败${error?.message ? `：${esc(error.message)}` : ''}</div>`
  })
}

async function renderPdfPreview(token, sessionId, info, convertOffice) {
  const body = $('#fileViewerBody')
  const meta = $('#fileViewerMeta')
  if (!body) return
  body.className = 'file-viewer-body is-pdf'
  body.innerHTML = `<div class="file-loading">${convertOffice ? '正在转换 Office 文档…' : '正在读取 PDF…'}</div>`
  if (meta) meta.textContent = `${fileKindTag(info.extension)}${info.bytes != null ? ` · ${fileBytesLabel(info.bytes)}` : ''} · 正在加载`
  let loadingTask
  if (convertOffice) {
    const response = await fetch(fileRouteUrl(sessionId, 'filepdf', info.path))
    if (!response.ok) throw await fileResponseError(response, 'Office 文件转换失败')
    const bytes = await response.arrayBuffer()
    if (token !== fileViewer.token) return
    const pdfjs = await loadPdfjs()
    if (token !== fileViewer.token) return
    loadingTask = pdfjs.getDocument({
      data: new Uint8Array(bytes),
      cMapUrl: '/pdfjs/cmaps/',
      cMapPacked: true,
      standardFontDataUrl: '/pdfjs/standard_fonts/',
      wasmUrl: '/pdfjs/wasm/',
      iccUrl: '/pdfjs/iccs/',
      isEvalSupported: false,
    })
  } else {
    const pdfjs = await loadPdfjs()
    if (token !== fileViewer.token) return
    loadingTask = pdfjs.getDocument({
      url: fileRouteUrl(sessionId, 'file', info.path),
      withCredentials: true,
      cMapUrl: '/pdfjs/cmaps/',
      cMapPacked: true,
      standardFontDataUrl: '/pdfjs/standard_fonts/',
      wasmUrl: '/pdfjs/wasm/',
      iccUrl: '/pdfjs/iccs/',
      isEvalSupported: false,
    })
  }
  fileViewer.loadingTask = loadingTask
  const pdf = await loadingTask.promise
  if (token !== fileViewer.token) { try { await pdf.destroy() } catch {}; return }
  fileViewer.pdfDoc = pdf
  const pageCount = Math.max(1, Number(pdf.numPages) || 1)
  body.className = 'file-viewer-body is-pdf'
  body.innerHTML = ''
  const toolbar = document.createElement('div')
  toolbar.className = 'file-pdf-toolbar'
  toolbar.textContent = `${convertOffice ? `${fileKindTag(info.extension)} 已转为 PDF · ` : ''}共 ${pageCount} 页 · 上下滑动 · 长按选字`
  body.appendChild(toolbar)
  const pages = document.createElement('div')
  pages.className = 'pdf-pages'
  body.appendChild(pages)
  if (meta) meta.textContent = `${fileKindTag(info.extension)}${info.bytes != null ? ` · ${fileBytesLabel(info.bytes)}` : ''} · ${pageCount} 页`
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue
      observer.unobserve(entry.target)
      renderPdfPage(token, pdf, Number(entry.target.dataset.page), entry.target)
    }
  }, { root: body, rootMargin: '700px 0px' })
  fileViewer.observer = observer
  for (let page = 1; page <= pageCount; page += 1) {
    const holder = document.createElement('div')
    holder.className = 'pdf-page'
    holder.dataset.page = String(page)
    const label = document.createElement('span')
    label.className = 'pdf-page-label'
    label.textContent = `第 ${page} 页`
    holder.appendChild(label)
    pages.appendChild(holder)
    observer.observe(holder)
  }
}

function buildMarkdownFileNode(rawText) {
  if (fileViewer.markdownMode === 'source') {
    const pre = document.createElement('pre')
    pre.className = 'file-code file-markdown-source'
    const code = document.createElement('code')
    code.textContent = rawText
    pre.appendChild(code)
    return pre
  }
  const content = document.createElement('div')
  content.className = 'md file-markdown'
  content.innerHTML = renderMarkdown(rawText, { baseDir: dirnameOfPath(fileViewer.path || '') })
  return content
}

async function renderFilePreview(token, sessionId, info) {
  const body = $('#fileViewerBody')
  if (!body) return
  body.className = 'file-viewer-body'
  body.replaceChildren()
  const rawUrl = fileRouteUrl(sessionId, 'file', info.path)
  if (info.kind === 'image') {
    const wrap = document.createElement('div')
    wrap.className = 'file-image-wrap'
    const image = document.createElement('img')
    image.className = 'file-image'
    image.alt = info.name || '图片'
    image.decoding = 'async'
    image.src = rawUrl
    image.addEventListener('error', () => {
      if (token === fileViewer.token) showFileViewerError('图片无法解码，可能是不受支持的图片格式')
    })
    wrap.appendChild(image)
    body.appendChild(wrap)
    return
  }
  if (info.kind === 'audio' || info.kind === 'video') {
    const wrap = document.createElement('div')
    wrap.className = 'file-media-wrap'
    const media = document.createElement(info.kind === 'audio' ? 'audio' : 'video')
    media.className = 'file-media'
    media.controls = true
    media.preload = 'metadata'
    if (info.kind === 'video') media.playsInline = true
    media.src = rawUrl
    wrap.appendChild(media)
    body.appendChild(wrap)
    return
  }
  if (info.kind === 'html') {
    body.classList.add('is-html')
    const frame = document.createElement('iframe')
    frame.className = 'file-html-frame'
    frame.title = info.name || 'HTML 预览'
    frame.setAttribute('sandbox', 'allow-scripts allow-forms allow-modals allow-popups')
    const htmlWidth = Math.max(240, Math.round(body.clientWidth || window.innerWidth || 390))
    frame.src = `${fileRouteUrl(sessionId, 'filehtml', info.path)}&vw=${htmlWidth}`
    body.appendChild(frame)
    return
  }
  if (info.kind === 'pdf') {
    await renderPdfPreview(token, sessionId, info, false)
    return
  }
  if (info.kind === 'office') {
    await renderPdfPreview(token, sessionId, info, true)
    return
  }
  if (info.kind === 'text' || info.kind === 'markdown' || info.kind === 'table') {
    const raw = await readTextPreview(token, sessionId, info)
    if (!raw || token !== fileViewer.token) return
    fileViewer.rawText = raw.text
    if (raw.truncated) body.appendChild(fileNote('仅预览文件开头约 2 MB，完整内容请下载查看。'))
    if (info.kind === 'markdown') {
      const content = buildMarkdownFileNode(raw.text)
      fileViewer.markdownNode = content
      body.appendChild(content)
      updateFileZoomUi()
      return
    }
    if (info.kind === 'table') {
      body.appendChild(renderDelimitedTable(raw.text, info.extension, raw.truncated))
      return
    }
    let text = raw.text
    if (info.extension === 'json') {
      try { text = JSON.stringify(JSON.parse(text), null, 2) } catch {}
    }
    const pre = document.createElement('pre')
    pre.className = 'file-code'
    const code = document.createElement('code')
    code.textContent = text
    pre.appendChild(code)
    body.appendChild(pre)
    return
  }
  const card = document.createElement('div')
  card.className = 'file-download-card'
  const icon = document.createElement('div')
  icon.className = 'file-download-icon'
  icon.textContent = fileKindTag(info.extension)
  const hint = document.createElement('span')
  hint.textContent = '这种文件暂不支持在线渲染，请在右上角下载后用本机应用打开。'
  card.append(icon, hint)
  body.appendChild(card)
}

async function openFilePreview(file) {
  const sessionId = fileViewer.sessionId || state.current?.sessionId || file?.sessionId
  if (!sessionId || !file?.path) return
  closeSheets()
  invalidateFilePreview()
  const token = fileViewer.token
  fileViewer.sessionId = sessionId
  fileViewer.path = file.path
  fileViewer.name = file.name || basename(file.path)
  fileViewer.description = file.description || ''
  document.body.classList.add('file-viewer-open')
  $('#fileViewer').hidden = false
  $('#fileViewerName').textContent = fileViewer.name
  $('#fileViewerMeta').textContent = '读取文件信息…'
  const body = $('#fileViewerBody')
  body.className = 'file-viewer-body'
  body.innerHTML = '<div class="file-loading"><span class="typing-dots" aria-hidden="true"><i></i><i></i><i></i></span><span>正在打开文件…</span></div>'
  for (const id of ['fileOpenTabBtn', 'fileDownloadBtn']) {
    const anchor = $(`#${id}`)
    if (anchor) anchor.hidden = true
  }
  try {
    const info = await api(`/sessions/${encodeURIComponent(sessionId)}/fileinfo?path=${encodeURIComponent(file.path)}`)
    if (token !== fileViewer.token) return
    fileViewer.info = info
    fileViewer.path = info.path || file.path
    fileViewer.name = info.name || fileViewer.name
    $('#fileViewerName').textContent = fileViewer.name
    $('#fileViewerMeta').textContent = `${fileKindTag(info.extension)}${info.bytes != null ? ` · ${fileBytesLabel(info.bytes)}` : ''}`
    const download = $('#fileDownloadBtn')
    download.href = fileRouteUrl(sessionId, 'file', fileViewer.path, true)
    download.hidden = false
    const openTab = $('#fileOpenTabBtn')
    openTab.href = info.kind === 'office'
      ? fileRouteUrl(sessionId, 'filepdf', fileViewer.path)
      : info.kind === 'html'
        ? fileRouteUrl(sessionId, 'filehtml', fileViewer.path)
        : fileRouteUrl(sessionId, 'file', fileViewer.path)
    openTab.hidden = false
    await renderFilePreview(token, sessionId, info)
    if (token !== fileViewer.token) return
    fileViewer.zoom = 1
    fileViewer.zoomable = FILE_ZOOMABLE_KINDS.has(info.kind) && !body.querySelector('.file-error')
    refreshFileZoom()
  } catch (error) {
    if (token !== fileViewer.token) return
    fileViewer.zoomable = false
    refreshFileZoom()
    console.error('file preview failed', error)
    showFileViewerError(error.message || '读取文件失败')
  }
}

function fileViewerCleanupOnLeave() {
  if (!$('#fileViewer')?.hidden) closeFileViewer()
}

// ---------------------------------------------------------------------------
// Slash commands (Host command registry)
// ---------------------------------------------------------------------------

function hideCommandMenu() {
  const menu = $('#commandMenu')
  if (!menu) return
  menu.hidden = true
  menu.replaceChildren()
}

function commandMatches(command, query) {
  const q = String(query ?? '').toLowerCase()
  if (!q) return true
  const alias = COMMAND_UI_NAMES[command.name] || ''
  if (command.name.toLowerCase().startsWith(q) || alias.startsWith(query) || alias.includes(query)) return true
  if (q.length < 2) return false
  return command.name.toLowerCase().includes(q)
    || String(command.description || '').toLowerCase().includes(q)
}

function looksLikeSlashCommand(text) {
  if (typeof text !== 'string' || !text.startsWith('/')) return false
  const match = /^\/([^\s\u3000]+)(?=$|[\t\n\r \u3000])/u.exec(text)
  if (!match) return false
  return /^[a-z][a-z0-9_-]*$/.test(match[1]) || Object.hasOwn(COMMAND_ALIASES, match[1])
}

function parseSlashCommand(text, commands) {
  if (typeof text !== 'string' || !text.startsWith('/')) return null
  const match = /^\/([^\s\u3000]+)(?=$|[\t\n\r \u3000])/u.exec(text)
  if (!match) return null
  const token = match[1]
  let name = null
  if (/^[a-z][a-z0-9_-]*$/.test(token)) name = token
  else if (Object.hasOwn(COMMAND_ALIASES, token)) name = COMMAND_ALIASES[token]
  else return null
  const rawRest = text.slice(match[0].length)
  if (name === 'model') return { kind: 'local-model' }
  if (!Array.isArray(commands)) return { kind: 'unresolved', name, rawRest }
  const descriptor = commands.find(command => command.name === name)
  if (!descriptor) return { kind: 'unknown', name }
  return {
    kind: 'host',
    name,
    descriptor,
    canonicalLine: `/${name}${rawRest}`,
    rawRest,
  }
}

async function loadCommands(current) {
  if (!current || state.current !== current) return null
  if (Array.isArray(current.commands)) return current.commands
  if (current.commandsPromise) return current.commandsPromise
  current.commandsLoading = true
  current.commandsError = ''
  updateCommandMenu()
  current.commandsPromise = (async () => {
    try {
      const data = await api(`/sessions/${encodeURIComponent(current.sessionId)}/commands`)
      if (state.current !== current) return null
      const hostCommands = (Array.isArray(data?.commands) ? data.commands : [])
        .filter(command => command && typeof command.name === 'string')
        .map(command => ({
          name: command.name,
          description: String(command.description ?? ''),
          ...(typeof command.input?.hint === 'string' ? { input: { hint: command.input.hint } } : {}),
          ...(command.input?.attachments === true
            ? { input: { hint: typeof command.input?.hint === 'string' ? command.input.hint : '', attachments: true } }
            : {}),
        }))
      current.commands = [LOCAL_MODEL_COMMAND, ...hostCommands]
      current.commandsError = ''
      return current.commands
    } catch (error) {
      if (state.current === current) {
        current.commandsError = error.message || '读取指令列表失败'
      }
      return null
    } finally {
      if (state.current === current) {
        current.commandsLoading = false
        current.commandsPromise = null
        updateCommandMenu()
      }
    }
  })()
  return current.commandsPromise
}

async function ensureCommands(current) {
  if (!current) return null
  if (Array.isArray(current.commands)) return current.commands
  return loadCommands(current)
}

function updateCommandMenu() {
  const menu = $('#commandMenu')
  const input = $('#composerInput')
  const current = state.current
  if (!menu || !input) return
  if (state.view !== 'chat' || !current) {
    menu.hidden = true
    return
  }
  const text = input.value
  let query = null
  if (text.startsWith('/')) {
    const rest = text.slice(1)
    if (!/[\s\u3000]/u.test(rest)) query = rest
  }
  if (query === null) {
    menu.hidden = true
    return
  }
  if (current.commands === null && !current.commandsLoading) {
    void loadCommands(current)
  }
  menu.hidden = false
  if (!Array.isArray(current.commands)) {
    const message = current.commandsError || '正在读取可用指令…'
    menu.innerHTML = `<div class="command-menu-head">${esc(message)}</div>`
    return
  }
  const matches = current.commands
    .filter(command => commandMatches(command, query))
    .slice(0, 12)
  if (matches.length === 0) {
    menu.innerHTML = '<div class="command-menu-head">没有匹配的指令</div>'
    return
  }
  const items = matches.map(command => {
    const alias = COMMAND_UI_NAMES[command.name]
    const title = alias ? `/${command.name} · /${alias}` : `/${command.name}`
    const hint = command.input?.hint || ''
    const description = COMMAND_UI_DESCRIPTIONS[command.name] || command.description || ''
    return `
      <button class="command-option" type="button" data-command="${esc(command.name)}">
        <span class="command-option-top">
          <span class="command-option-name">${esc(title)}</span>
          <span class="command-option-hint">${esc(hint)}</span>
        </span>
        <span class="command-option-desc">${esc(description)}</span>
      </button>
    `
  }).join('')
  menu.innerHTML = `<div class="command-menu-head">可用指令 · 选中后补全，再点发送</div>${items}`
}

function chooseCommand(name) {
  const current = state.current
  const input = $('#composerInput')
  if (!current || !input) return
  const descriptor = (current.commands || []).find(command => command.name === name)
  if (!descriptor) return
  if (name === 'model') {
    if (state.images.length > 0) {
      showToast('切换模型不附带图片，请先移除图片')
      return
    }
    input.value = ''
    autoResizeComposer()
    updateComposer()
    hideCommandMenu()
    void openModelSheet()
    return
  }
  input.value = descriptor.input?.hint ? `/${name} ` : `/${name}`
  input.focus()
  autoResizeComposer()
  updateComposer()
  hideCommandMenu()
  try {
    const position = input.value.length
    input.setSelectionRange(position, position)
  } catch {}
}

function splitCommandLine(line) {
  const match = /^\/([a-z][a-z0-9_-]*)(?=$|[\t\n\r ])/u.exec(String(line || ''))
  if (!match) return { name: 'command', args: '' }
  return { name: match[1], args: String(line).slice(match[0].length) }
}

function upsertCommandResult(current, commandId, line, result) {
  const id = String(commandId || `local-${current.localSeq || 1}`)
  let entry = current.commandEntries.get(id)
  const { name, args } = splitCommandLine(line)
  if (!entry) {
    entry = {
      kind: 'command',
      id: `cmd-${id}`,
      commandId: id,
      name,
      args,
      status: 'pending',
      text: '',
      time: Date.now(),
      version: 1,
    }
    current.commandEntries.set(id, entry)
    current.entries.push(entry)
  } else {
    entry.name = name || entry.name
    entry.args = args
  }
  entry.status = result?.kind === 'error' ? 'error' : 'done'
  entry.text = typeof result?.text === 'string' ? result.text : ''
  entry.version += 1
}

async function runSlashCommand(current, command, input, images, uploadedFiles = []) {
  let data
  try {
    data = await api(`/sessions/${encodeURIComponent(current.sessionId)}/command`, {
      method: 'POST',
      body: {
        line: command.canonicalLine,
        images: images.map(image => ({ mediaType: image.mediaType, data: image.data, name: image.name })),
        files: uploadedFiles.map(upload => upload.receiptId).filter(Boolean),
      },
    })
  } catch (error) {
    showToast(error.message || '指令执行失败')
    return
  }
  if (state.current !== current) return
  if (!data?.handled) {
    showToast(`当前 DSH 没有指令 /${command.name}`)
    return
  }
  const result = data.result && typeof data.result === 'object'
    ? { kind: data.result.kind === 'error' ? 'error' : 'success', ...(typeof data.result.text === 'string' ? { text: data.result.text } : {}) }
    : { kind: 'success' }
  upsertCommandResult(current, data.commandId, data.line || command.canonicalLine, result)
  showToast(result.kind === 'error'
    ? `指令 /${command.name} 执行失败${result.text ? `：${String(result.text).slice(0, 120)}` : ''}`
    : `指令 /${command.name} 已执行`)
  if (result.kind !== 'error') {
    input.value = ''
    state.images = []
    state.files = []
    autoResizeComposer()
    renderImagePreviews()
    renderFilePreviews()
    hideCommandMenu()
    updateComposer()
  }
  syncTranscript(current, { forceBottom: true })
  updateChatHeader()
  updateChatStatus()
  updateStreamingSlot()
  updateComposer()
}

// ---------------------------------------------------------------------------
// Composer, sending, images
// ---------------------------------------------------------------------------

function autoResizeComposer() {
  const input = $('#composerInput')
  if (!input) return
  input.style.height = 'auto'
  const next = Math.min(input.scrollHeight, 132)
  input.style.height = `${Math.max(38, next)}px`
}

function updateComposer() {
  const current = state.current
  const input = $('#composerInput')
  const attach = $('#attachBtn')
  const send = $('#sendBtn')
  const stop = $('#stopBtn')
  const modeRow = $('#modeRow')
  if (!current) return
  if (current.terminalError) {
    input.disabled = true
    attach.disabled = true
    send.disabled = true
    stop.hidden = true
    modeRow.hidden = true
    input.placeholder = '会话不可用，请返回会话列表'
    return
  }
  input.disabled = false
  attach.disabled = false
  const hasText = input.value.trim().length > 0
  send.disabled = state.submitting || (!hasText && state.images.length === 0 && state.files.length === 0)
  stop.hidden = !current.running
  modeRow.hidden = !current.running
  input.placeholder = current.running ? '继续交代任务…' : '给 DSH 发消息…'
  for (const button of $$('.seg', modeRow)) {
    const active = button.dataset.mode === state.mode
    button.classList.toggle('active', active)
    button.setAttribute('aria-pressed', active ? 'true' : 'false')
  }
  updateScrollButton()
}

function renderImagePreviews() {
  const container = $('#imagePreviews')
  if (!container) return
  if (state.images.length === 0) {
    container.hidden = true
    container.replaceChildren()
    return
  }
  container.hidden = false
  container.replaceChildren()
  state.images.forEach((image, index) => {
    const wrap = document.createElement('div')
    wrap.className = 'image-preview'
    const img = document.createElement('img')
    img.src = `data:${image.mediaType};base64,${image.data}`
    img.alt = image.name || `图片 ${index + 1}`
    const remove = document.createElement('button')
    remove.type = 'button'
    remove.className = 'image-remove'
    remove.dataset.imageIndex = String(index)
    remove.setAttribute('aria-label', `移除图片 ${index + 1}`)
    remove.textContent = '×'
    wrap.appendChild(img)
    wrap.appendChild(remove)
    container.appendChild(wrap)
  })
}

function removeImage(index) {
  state.images.splice(index, 1)
  renderImagePreviews()
  updateComposer()
}

function fileUploadStatusText(item) {
  if (item.status === 'uploading') return `上传中 ${Math.max(0, Math.min(100, Math.round(Number(item.progress) || 0)))}%`
  if (item.status === 'uploaded') return `已上传 · ${fileBytesLabel(item.uploadedBytes || item.size)}`
  if (item.status === 'error') return '上传失败'
  if (item.status === 'cancelled') return '已取消'
  return fileBytesLabel(item.size)
}

function renderFilePreviews() {
  const container = $('#filePreviews')
  if (!container) return
  if (state.files.length === 0) {
    container.hidden = true
    container.replaceChildren()
    return
  }
  container.hidden = false
  container.replaceChildren()
  state.files.forEach((item, index) => {
    const chip = document.createElement('div')
    chip.className = 'file-preview'
    chip.dataset.fileId = item.id || ''
    chip.dataset.fileIndex = String(index)
    chip.classList.toggle('is-uploading', item.status === 'uploading')
    chip.classList.toggle('is-uploaded', item.status === 'uploaded')
    chip.classList.toggle('is-error', item.status === 'error')
    const icon = document.createElement('span')
    icon.className = 'file-preview-icon'
    icon.textContent = fileKindTag(fileExtensionOf(item.name))
    const info = document.createElement('span')
    info.className = 'file-preview-info'
    const name = document.createElement('span')
    name.className = 'file-preview-name'
    name.textContent = item.name
    const size = document.createElement('span')
    size.className = 'file-preview-size'
    size.textContent = fileUploadStatusText(item)
    if (item.status === 'error' && item.error) size.title = item.error
    info.append(name, size)
    if (item.status === 'uploading') {
      const progress = document.createElement('span')
      progress.className = 'file-preview-progress'
      const bar = document.createElement('i')
      bar.style.width = `${Math.max(0, Math.min(100, Math.round(Number(item.progress) || 0)))}%`
      progress.appendChild(bar)
      info.appendChild(progress)
    }
    const actions = document.createElement('span')
    actions.className = 'file-preview-actions'
    if (item.status === 'uploading') {
      const cancel = document.createElement('button')
      cancel.type = 'button'
      cancel.className = 'file-preview-action'
      cancel.dataset.fileAction = 'cancel'
      cancel.dataset.fileIndex = String(index)
      cancel.setAttribute('aria-label', `取消上传 ${item.name}`)
      cancel.textContent = '取消'
      actions.appendChild(cancel)
    } else if (item.status === 'error' || item.status === 'cancelled') {
      const retry = document.createElement('button')
      retry.type = 'button'
      retry.className = 'file-preview-action'
      retry.dataset.fileAction = 'retry'
      retry.dataset.fileIndex = String(index)
      retry.setAttribute('aria-label', `重试上传 ${item.name}`)
      retry.textContent = '重试'
      actions.appendChild(retry)
    }
    const remove = document.createElement('button')
    remove.type = 'button'
    remove.className = 'file-preview-remove'
    remove.dataset.fileAction = 'remove'
    remove.dataset.fileIndex = String(index)
    remove.setAttribute('aria-label', `移除文件 ${item.name}`)
    remove.textContent = '×'
    actions.appendChild(remove)
    chip.append(icon, info, actions)
    container.appendChild(chip)
  })
}

function updateFileUploadProgress(item) {
  const chip = $$('#filePreviews .file-preview').find(node => node.dataset.fileId === item.id)
  if (!chip) return
  const percent = Math.max(0, Math.min(100, Math.round(Number(item.progress) || 0)))
  const bar = chip.querySelector('.file-preview-progress > i')
  if (bar) bar.style.width = `${percent}%`
  const label = chip.querySelector('.file-preview-size')
  if (label) label.textContent = `上传中 ${percent}%`
}

function removeFile(index) {
  const item = state.files[index]
  if (item?.xhr) { try { item.xhr.abort() } catch {} }
  state.files.splice(index, 1)
  renderFilePreviews()
  updateComposer()
}

function cancelFileUpload(index) {
  const item = state.files[index]
  if (!item?.xhr) return
  try { item.xhr.abort() } catch {}
}

async function retryFileUpload(index) {
  const current = state.current
  const item = state.files[index]
  if (!current || !item || state.submitting) return
  state.submitting = true
  updateComposer()
  try {
    await uploadFileAttachment(current, item)
    if (state.current === current) showToast(`${item.name} 已上传`)
  } catch (error) {
    if (error?.name !== 'AbortError') showToast(error.message || '上传失败')
  } finally {
    state.submitting = false
    if (state.current === current) { renderFilePreviews(); updateComposer() }
  }
}

function uploadFileAttachment(current, item) {
  return new Promise((resolve, reject) => {
    if (!item?.file) { reject(new Error('文件已不可用，请重新选择')); return }
    item.status = 'uploading'
    item.progress = 0
    item.error = ''
    item.receiptId = null
    item.uploadedBytes = 0
    renderFilePreviews()
    updateComposer()
    const xhr = new XMLHttpRequest()
    item.xhr = xhr
    xhr.open('POST', `/api/sessions/${encodeURIComponent(current.sessionId)}/upload?name=${encodeURIComponent(item.name)}`)
    xhr.setRequestHeader('x-phone-remote', '1')
    xhr.setRequestHeader('content-type', item.file?.type || 'application/octet-stream')
    xhr.upload.onprogress = event => {
      if (item.xhr !== xhr || !event.lengthComputable || !event.total) return
      item.progress = Math.max(0, Math.min(100, (event.loaded / event.total) * 100))
      updateFileUploadProgress(item)
    }
    xhr.onload = () => {
      if (item.xhr !== xhr) return
      item.xhr = null
      let data = null
      try { data = JSON.parse(xhr.responseText || '{}') } catch {}
      if (xhr.status < 200 || xhr.status >= 300) {
        const error = new Error(data?.error?.message || `文件上传失败（${xhr.status}）`)
        error.status = xhr.status
        if (data?.error?.code) error.code = data.error.code
        item.status = 'error'
        item.error = error.message
        renderFilePreviews()
        reject(error)
        return
      }
      if (!data?.receiptId) {
        const error = new Error('文件上传失败：没有回执')
        item.status = 'error'
        item.error = error.message
        renderFilePreviews()
        reject(error)
        return
      }
      item.status = 'uploaded'
      item.progress = 100
      item.receiptId = data.receiptId
      item.uploadedBytes = Number(data.file?.bytes) || item.size
      item.error = ''
      renderFilePreviews()
      resolve(data)
    }
    xhr.onerror = () => {
      if (item.xhr !== xhr) return
      item.xhr = null
      item.status = 'error'
      item.error = '网络错误，请稍后重试'
      renderFilePreviews()
      reject(new Error('文件上传失败：网络错误'))
    }
    xhr.onabort = () => {
      if (item.xhr !== xhr) return
      item.xhr = null
      item.status = 'cancelled'
      item.progress = 0
      renderFilePreviews()
      const error = new Error('已取消上传')
      error.name = 'AbortError'
      reject(error)
    }
    try { xhr.send(item.file) }
    catch (error) {
      item.xhr = null
      item.status = 'error'
      item.error = error?.message || '网络错误'
      renderFilePreviews()
      reject(new Error(item.error))
    }
  })
}

let pickedFileSeq = 0
async function handlePickedFiles(files) {
  const incoming = Array.from(files || [])
  if (incoming.length === 0) return
  const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
  const images = []
  const others = []
  for (const file of incoming) {
    if (imageTypes.has(file.type)) images.push(file)
    else others.push(file)
  }
  if (images.length > 0) await handleImageFiles(images)
  if (others.length > 0) {
    const room = 10 - state.files.length
    if (room <= 0) {
      showToast('一次最多添加 10 个文件')
    } else {
      for (const file of others.slice(0, room)) {
        state.files.push({
          id: `file-${Date.now()}-${++pickedFileSeq}`,
          name: String(file.name || '文件').slice(0, 240),
          size: Number(file.size) || 0,
          file,
          status: 'pending',
          progress: 0,
          error: '',
          receiptId: null,
          uploadedBytes: 0,
          xhr: null,
        })
      }
      if (others.length > room) showToast('一次最多添加 10 个文件')
    }
  }
  renderFilePreviews()
  updateComposer()
}

function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('读取图片失败'))
    reader.onload = () => resolve(String(reader.result))
    reader.readAsDataURL(file)
  })
}

async function prepareImage(file) {
  if (!file || !file.type || !file.type.startsWith('image/')) {
    throw new Error('只能添加图片文件')
  }
  const allowed = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
  if (!allowed.includes(file.type)) {
    throw new Error('只支持 PNG、JPEG、WebP 和 GIF 图片')
  }
  if (file.type === 'image/gif') {
    if (file.size > 8 * 1024 * 1024) throw new Error('GIF 图片过大')
    const dataUrl = await readAsDataUrl(file)
    return fromImageDataUrl(dataUrl, file.name)
  }
  let bitmap
  try {
    bitmap = await createImageBitmap(file)
  } catch {
    // Fall back to a raw read; the server will validate the bytes.
    if (file.size > 8 * 1024 * 1024) throw new Error('图片过大，无法读取')
    const dataUrl = await readAsDataUrl(file)
    return fromImageDataUrl(dataUrl, file.name)
  }
  try {
    const maxDimension = 1600
    const scale = Math.min(1, maxDimension / Math.max(bitmap.width, bitmap.height))
    const needsResize = scale < 1 || file.size > 2.5 * 1024 * 1024
    if (!needsResize) {
      const dataUrl = await readAsDataUrl(file)
      return fromImageDataUrl(dataUrl, file.name)
    }
    const width = Math.max(1, Math.round(bitmap.width * scale))
    const height = Math.max(1, Math.round(bitmap.height * scale))
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d')
    if (!context) throw new Error('浏览器无法处理这张图片')
    context.fillStyle = '#ffffff'
    context.fillRect(0, 0, width, height)
    context.drawImage(bitmap, 0, 0, width, height)
    const dataUrl = canvas.toDataURL('image/jpeg', 0.86)
    return fromImageDataUrl(dataUrl, file.name)
  } finally {
    try { bitmap.close() } catch {}
  }
}

function fromImageDataUrl(dataUrl, name) {
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(dataUrl)
  if (!match) throw new Error('图片编码失败')
  const mediaType = match[1]
  const data = match[2]
  if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mediaType)) {
    throw new Error('图片格式不受支持')
  }
  return { mediaType, data, name: String(name || 'image').slice(0, 120) }
}

async function handleImageFiles(files) {
  const incoming = Array.from(files || [])
  if (incoming.length === 0) return
  const room = 4 - state.images.length
  if (room <= 0) {
    showToast('一次最多发送 4 张图片')
    return
  }
  const accepted = incoming.slice(0, room)
  if (incoming.length > room) showToast('一次最多发送 4 张图片')
  for (const file of accepted) {
    try {
      const prepared = await prepareImage(file)
      state.images.push(prepared)
    } catch (error) {
      showToast(error.message || '添加图片失败')
    }
  }
  renderImagePreviews()
  updateComposer()
}

async function uploadSelectedFiles(current, files) {
  const uploadedFiles = []
  for (const item of files) {
    if (state.current !== current) return null
    if (item.status === 'uploaded' && item.receiptId) {
      uploadedFiles.push({ receiptId: item.receiptId, file: { name: item.name, bytes: item.uploadedBytes || item.size } })
      continue
    }
    showToast(`正在上传 ${item.name}…`)
    try {
      uploadedFiles.push(await uploadFileAttachment(current, item))
    } catch (error) {
      if (error?.name === 'AbortError') {
        showToast(`已取消上传 ${item.name}`)
        return null
      }
      throw error
    }
  }
  return uploadedFiles
}

async function sendMessage() {
  const current = state.current
  const input = $('#composerInput')
  if (!current || state.submitting || current.terminalError) return
  const text = input.value
  if (!text.trim() && state.images.length === 0 && state.files.length === 0) return
  const images = state.images.slice()
  const files = state.files.slice()
  state.submitting = true
  updateComposer()
  try {
    // A slash line is a Host command, never a model prompt. Resolve aliases
    // and the session-scoped command directory before deciding what it is.
    if (text.startsWith('/')) {
      let commands = current.commands
      if (!Array.isArray(commands)) commands = await ensureCommands(current)
      if (state.current !== current) return
      if (!Array.isArray(commands) && looksLikeSlashCommand(text)) {
        showToast(current.commandsError || '读取指令列表失败，请稍后重试')
        return
      }
      const command = Array.isArray(commands) ? parseSlashCommand(text, commands) : null
      if (command) {
        if (command.kind === 'local-model') {
          if (state.images.length > 0 || files.length > 0) {
            showToast('切换模型不附带附件，请先移除图片/文件')
            return
          }
          input.value = ''
          autoResizeComposer()
          updateComposer()
          hideCommandMenu()
          await openModelSheet()
          return
        }
        if (command.kind === 'unknown') {
          showToast(`未知指令：/${command.name}，输入 / 查看可用指令`)
          return
        }
        if (command.kind === 'host') {
          if ((images.length > 0 || files.length > 0) && command.descriptor.input?.attachments !== true) {
            showToast('这个指令不支持附件')
            return
          }
          const uploadedForCommand = await uploadSelectedFiles(current, files)
          if (state.current !== current || !uploadedForCommand) return
          await runSlashCommand(current, command, input, images, uploadedForCommand)
          return
        }
      }
    }

    const uploadedFiles = await uploadSelectedFiles(current, files)
    if (state.current !== current || !uploadedFiles) return

    const wasRunning = current.running
    const mode = wasRunning ? state.mode : 'queue'
    const timeZone = (() => {
      try { return Intl.DateTimeFormat().resolvedOptions().timeZone } catch { return undefined }
    })()
    const body = {
      text,
      mode,
      images: images.map(image => ({ mediaType: image.mediaType, data: image.data, name: image.name })),
      files: uploadedFiles.map(upload => upload.receiptId),
    }
    if (timeZone) body.clientTimeZone = timeZone
    await api(`/sessions/${encodeURIComponent(current.sessionId)}/prompt`, { method: 'POST', body })
    if (state.current !== current) return
    state.images = []
    state.files = []
    input.value = ''
    autoResizeComposer()
    renderImagePreviews()
    renderFilePreviews()
    hideCommandMenu()
    if (wasRunning) {
      // Queue/steer while a turn is running is pending input, not a message
      // that has been delivered. DSH shows it in the inbox/queue until the
      // Agent actually consumes it; mirror that by not adding a transcript
      // bubble optimistically. The durable user event will add it later.
      showToast(mode === 'steer' ? '已插队，等待送达' : '已加入排队')
      updateComposer()
      updateChatHeader()
      updateStreamingSlot()
      await refreshChatState(current)
      if (!current.ws && !current.reconnectTimer) reconnectStream()
      return
    }
    current.entries.push({
      kind: 'user',
      id: `local-${++current.localSeq}`,
      local: true,
      text: text.trim() ? text : '',
      images: images.length,
      files: uploadedFiles.map(upload => ({
        name: String(upload.file?.name || '文件'),
        bytes: Number(upload.file?.bytes) || 0,
      })),
      time: Date.now(),
      version: 1,
    })
    current.running = true
    syncTranscript(current, { forceBottom: true })
    updateComposer()
    updateChatHeader()
    updateStreamingSlot()
    void refreshChatState(current)
    if (!current.ws && !current.reconnectTimer) reconnectStream()
  } catch (error) {
    showToast(error.message || '发送失败')
  } finally {
    state.submitting = false
    renderFilePreviews()
    updateComposer()
  }
}

async function stopTurn() {
  const current = state.current
  if (!current) return
  const button = $('#stopBtn')
  button.disabled = true
  try {
    await api(`/sessions/${encodeURIComponent(current.sessionId)}/cancel`, { method: 'POST', body: {} })
    showToast('已请求停止当前轮次')
    void refreshChatState(current)
  } catch (error) {
    showToast(error.message || '停止失败')
  } finally {
    button.disabled = false
  }
}

// ---------------------------------------------------------------------------
// Model and reasoning controls
// ---------------------------------------------------------------------------

function normalizeSelection(value) {
  if (!value || typeof value !== 'object') return null
  const provider = typeof value.provider === 'string' ? value.provider.trim() : ''
  const model = typeof value.model === 'string' ? value.model.trim() : ''
  if (!provider || !model) return null
  const effort = typeof value.reasoningEffort === 'string' && value.reasoningEffort.trim()
    ? value.reasoningEffort.trim()
    : undefined
  return { provider, model, ...(effort === undefined ? {} : { reasoningEffort: effort }) }
}

function findModelChoice(catalog, selection) {
  if (!catalog || !selection || !Array.isArray(catalog.groups)) return null
  for (const group of catalog.groups) {
    if (!group || group.id !== selection.provider) continue
    const model = (group.models || []).find(item => item && item.id === selection.model)
    if (model) return { group, model }
  }
  return null
}

function effectiveEffort(selection, model) {
  if (!model || !model.reasoning) return undefined
  return selection?.reasoningEffort ?? model.reasoning.defaultEffort
}

function effortLabel(model, effort) {
  if (!model?.reasoning) return ''
  if (!effort) return '默认'
  return (model.reasoning.efforts || []).find(item => item.id === effort)?.name || effort
}

function modelBarInfo(current) {
  const selection = normalizeSelection(current?.modelSelection)
  if (!selection) {
    return { name: current?.modelLoading ? '读取中…' : '模型信息不可用', effort: '', title: '', selection: null, found: null }
  }
  const found = findModelChoice(current.modelCatalog, selection)
  const name = found?.model?.name || selection.model
  let effort = ''
  if (found?.model?.reasoning) {
    effort = effortLabel(found.model, effectiveEffort(selection, found.model))
  } else if (!found && selection.reasoningEffort) {
    effort = selection.reasoningEffort
  }
  const title = `${selection.provider}/${selection.model}${effort ? ` · 思考 ${effort}` : ''}`
  return { name, effort, title, selection, found }
}

function renderModelBar() {
  const current = state.current
  if (!current) return
  const button = $('#chatModelBtn')
  const nameEl = $('#chatModelName')
  const badge = $('#chatEffortBadge')
  const summary = $('#menuModelSummary')
  if (!button || !nameEl || !badge) return
  const info = modelBarInfo(current)
  nameEl.textContent = info.name
  if (info.effort) {
    badge.textContent = `思考 ${info.effort}`
    badge.hidden = false
  } else {
    badge.hidden = true
    badge.textContent = ''
  }
  button.title = info.title || '模型与思考强度'
  button.disabled = Boolean(current.terminalError)
  if (summary) {
    summary.textContent = info.selection
      ? `当前：${info.title}`
      : (current.modelLoading ? '读取中…' : '读取失败，点击重试')
  }
  if (state.chatInfoCollapsed) updateChatHeader()
}

async function loadModelState(current, { showToastOnError = false } = {}) {
  if (!current || state.current !== current) return
  if (current.modelPromise) return current.modelPromise
  current.modelLoading = true
  current.modelError = ''
  renderModelBar()
  current.modelPromise = (async () => {
    try {
      const data = await api(`/sessions/${encodeURIComponent(current.sessionId)}/model`)
      if (state.current !== current) return
      current.modelCatalog = data && data.catalog && typeof data.catalog === 'object' ? data.catalog : null
      const selection = normalizeSelection(data?.selection)
      if (selection) current.modelSelection = selection
      current.modelLoading = false
      current.modelError = ''
      renderModelBar()
      if (!$('#modelSheet').hidden) populateModelSheet()
    } catch (error) {
      if (state.current !== current) return
      current.modelLoading = false
      current.modelError = error.message || '读取模型信息失败'
      renderModelBar()
      if (showToastOnError) showToast(current.modelError)
    } finally {
      current.modelPromise = null
    }
  })()
  return current.modelPromise
}

function currentSheetChoice() {
  const current = state.current
  const select = $('#modelSelect')
  if (!current || !select) return null
  const match = /^m:(\d+):(\d+)$/.exec(select.value)
  if (!match) return null
  const group = current.modelCatalog?.groups?.[Number(match[1])]
  const model = group?.models?.[Number(match[2])]
  return group && model ? { group, model } : null
}

function setModelApplyDisabled(disabled) {
  const button = $('#modelApplyBtn')
  if (button) button.disabled = disabled
}

function hideModelError() {
  const el = $('#modelError')
  if (!el) return
  el.hidden = true
  el.textContent = ''
}

function showModelError(message) {
  const el = $('#modelError')
  if (!el) return
  el.textContent = message
  el.hidden = false
}

function updateEffortDescription() {
  const choice = currentSheetChoice()
  const description = $('#effortDescription')
  const select = $('#effortSelect')
  if (!description || !select) return
  const effort = choice?.model?.reasoning?.efforts?.find(item => item.id === select.value)
  if (effort?.description) {
    description.textContent = effort.description
    description.hidden = false
  } else {
    description.textContent = ''
    description.hidden = true
  }
}

function updateModelSheetFields() {
  const current = state.current
  const choice = currentSheetChoice()
  const description = $('#modelDescription')
  const effortField = $('#effortField')
  const effortSelect = $('#effortSelect')
  const effortUnsupported = $('#effortUnsupported')
  const effortHint = $('#effortHint')
  const effortDescription = $('#effortDescription')
  if (!description || !effortField || !effortSelect || !effortUnsupported || !effortHint) return
  hideModelError()
  if (!choice) {
    description.hidden = true
    effortField.hidden = true
    effortUnsupported.hidden = true
    setModelApplyDisabled(true)
    return
  }
  setModelApplyDisabled(false)
  description.textContent = choice.model.description || ''
  description.hidden = !choice.model.description
  const reasoning = choice.model.reasoning
  if (!reasoning || !Array.isArray(reasoning.efforts) || reasoning.efforts.length === 0) {
    effortField.hidden = true
    effortUnsupported.hidden = Boolean(reasoning && reasoning.defaultEffort)
    if (reasoning && reasoning.defaultEffort) {
      effortUnsupported.textContent = `该模型固定使用默认思考强度：${effortLabel(choice.model, reasoning.defaultEffort)}`
      effortUnsupported.hidden = false
    } else {
      effortUnsupported.textContent = '该模型不提供思考强度选项。'
      effortUnsupported.hidden = false
    }
    effortDescription.hidden = true
    effortSelect.replaceChildren()
    return
  }
  effortUnsupported.hidden = true
  effortField.hidden = false
  effortHint.textContent = reasoning.defaultEffort
    ? `模型默认：${effortLabel(choice.model, reasoning.defaultEffort)}`
    : ''
  effortHint.hidden = !reasoning.defaultEffort
  const choices = []
  if (reasoning.defaultEffort === undefined) {
    choices.push({ value: '', label: '模型默认' })
  }
  for (const effort of reasoning.efforts) {
    choices.push({ value: effort.id, label: effort.name || effort.id })
  }
  effortSelect.replaceChildren()
  for (const item of choices) {
    const option = document.createElement('option')
    option.value = item.value
    option.textContent = item.label
    effortSelect.appendChild(option)
  }
  const selection = normalizeSelection(current?.modelSelection)
  const sameRoute = selection
    && selection.provider === choice.group.id
    && selection.model === choice.model.id
  let desired
  if (sameRoute && typeof selection.reasoningEffort === 'string') desired = selection.reasoningEffort
  else if (sameRoute && selection.reasoningEffort === undefined && choices.some(item => item.value === '')) desired = ''
  else desired = reasoning.defaultEffort ?? ''
  if (!choices.some(item => item.value === desired)) desired = choices[0]?.value ?? ''
  effortSelect.value = desired
  updateEffortDescription()
}

function populateModelSheet() {
  const current = state.current
  const select = $('#modelSelect')
  const note = $('#modelSheetNote')
  if (!current || !select) return false
  const catalog = current.modelCatalog
  const selection = normalizeSelection(current.modelSelection)
  select.replaceChildren()
  if (note) {
    note.hidden = true
    note.textContent = ''
  }
  hideModelError()
  const groups = Array.isArray(catalog?.groups) ? catalog.groups : []
  if (groups.length === 0) {
    setModelApplyDisabled(true)
    showModelError(current.modelError || '当前没有可用的模型列表，请稍后重试。')
    return false
  }
  let selectedValue = ''
  groups.forEach((group, groupIndex) => {
    if (!group || !Array.isArray(group.models) || group.models.length === 0) return
    const optgroup = document.createElement('optgroup')
    optgroup.label = group.name || group.id
    group.models.forEach((model, modelIndex) => {
      const option = document.createElement('option')
      const value = `m:${groupIndex}:${modelIndex}`
      option.value = value
      option.textContent = model.name || model.id
      optgroup.appendChild(option)
      if (selection && selection.provider === group.id && selection.model === model.id) selectedValue = value
    })
    if (optgroup.childElementCount > 0) select.appendChild(optgroup)
  })
  if (!select.options.length) {
    setModelApplyDisabled(true)
    showModelError('当前没有可用的模型列表，请稍后重试。')
    return false
  }
  if (!selectedValue) {
    selectedValue = select.options[0].value
    if (note && selection) {
      note.textContent = `当前模型 ${selection.provider}/${selection.model} 不在可用列表中，请选择一个新的模型。`
      note.hidden = false
    }
  }
  select.value = selectedValue
  updateModelSheetFields()
  return true
}

async function openModelSheet() {
  const current = state.current
  if (!current) return
  if (current.terminalError) {
    showToast('会话不可用，无法切换模型')
    return
  }
  if (!current.modelCatalog) {
    await loadModelState(current, { showToastOnError: true })
    if (state.current !== current || !current.modelCatalog) return
  }
  openSheet('modelSheet')
  populateModelSheet()
}

async function applyModelSelection() {
  const current = state.current
  if (!current) return
  const choice = currentSheetChoice()
  if (!choice) {
    showModelError('请选择一个模型')
    return
  }
  const button = $('#modelApplyBtn')
  if (button.disabled) return
  const reasoning = choice.model.reasoning
  const effortValue = reasoning ? $('#effortSelect').value : ''
  const body = { provider: choice.group.id, model: choice.model.id }
  if (reasoning && effortValue) body.reasoningEffort = effortValue
  button.disabled = true
  const originalLabel = button.textContent
  button.textContent = '应用中…'
  hideModelError()
  try {
    const result = await api(`/sessions/${encodeURIComponent(current.sessionId)}/model`, { method: 'POST', body })
    if (state.current !== current) return
    const selected = normalizeSelection(result?.selected) || normalizeSelection(body)
    if (selected) current.modelSelection = selected
    current.modelError = ''
    closeSheets()
    renderModelBar()
    const found = selected ? findModelChoice(current.modelCatalog, selected) : null
    const effort = found?.model?.reasoning
      ? effortLabel(found.model, effectiveEffort(selected, found.model))
      : ''
    showToast(`已切换为 ${found?.model?.name || selected?.model || '模型'}${effort ? ` · 思考 ${effort}` : ''}`)
  } catch (error) {
    showModelError(error.message || '切换模型失败')
  } finally {
    button.disabled = false
    button.textContent = originalLabel
  }
}

// ---------------------------------------------------------------------------
// Session permission preset (sandbox + tool approval policy)
// ---------------------------------------------------------------------------

function currentPermissionOption() {
  const current = state.current
  const data = current?.permissionData
  if (!data || !Array.isArray(data.options)) return null
  return data.options.find(option => option.value === data.current) || null
}

function renderPermissionSummary() {
  const current = state.current
  const summary = $('#menuPermissionSummary')
  if (!summary || !current) return
  const option = currentPermissionOption()
  if (option) summary.textContent = `当前：${option.name}`
  else if (current.permissionData?.current) summary.textContent = `当前：${current.permissionData.current}`
  else if (current.permissionLoading) summary.textContent = '读取中…'
  else summary.textContent = current.permissionError ? '读取失败，点击重试' : '读取中…'
}

async function loadPermissionState(current, { force = false, showToastOnError = false } = {}) {
  if (!current || state.current !== current) return null
  if (current.permissionPromise && !force) return current.permissionPromise
  current.permissionLoading = true
  current.permissionError = ''
  renderPermissionSummary()
  current.permissionPromise = (async () => {
    try {
      const data = await api(`/sessions/${encodeURIComponent(current.sessionId)}/permission`)
      if (state.current !== current) return null
      current.permissionData = {
        current: typeof data?.current === 'string' ? data.current : '',
        options: Array.isArray(data?.options) ? data.options : [],
      }
      current.permissionError = ''
      renderPermissionSummary()
      if (!$('#permissionSheet').hidden) populatePermissionSheet()
      return current.permissionData
    } catch (error) {
      if (state.current !== current) return null
      current.permissionError = error.message || '读取权限预设失败'
      renderPermissionSummary()
      if (showToastOnError) showToast(current.permissionError)
      return null
    } finally {
      if (state.current === current) current.permissionLoading = false
      current.permissionPromise = null
    }
  })()
  return current.permissionPromise
}

function hidePermissionError() {
  const error = $('#permissionError')
  if (error) {
    error.hidden = true
    error.textContent = ''
  }
}

function showPermissionError(message) {
  const error = $('#permissionError')
  if (error) {
    error.textContent = message
    error.hidden = false
  }
}

function updatePermissionDescription() {
  const select = $('#permissionSelect')
  const description = $('#permissionDescription')
  const apply = $('#permissionApplyBtn')
  if (!select || !description || !apply) return
  const current = state.current
  const option = current?.permissionData?.options?.find(item => item.value === select.value)
  description.textContent = option?.description || ''
  description.hidden = !option?.description
  apply.disabled = select.value === '__current__' || !select.value
}

function populatePermissionSheet() {
  const current = state.current
  const select = $('#permissionSelect')
  if (!current || !select) return false
  const data = current.permissionData
  select.replaceChildren()
  hidePermissionError()
  if (!data || !Array.isArray(data.options) || data.options.length === 0) {
    setPermissionApplyDisabled(true)
    showPermissionError(current.permissionError || '当前没有可用的权限预设。')
    return false
  }
  let found = false
  for (const item of data.options) {
    const option = document.createElement('option')
    option.value = item.value
    option.textContent = item.name || item.value
    if (item.value === data.current) found = true
    select.appendChild(option)
  }
  if (!found && data.current) {
    const option = document.createElement('option')
    option.value = '__current__'
    option.textContent = `当前：${data.current}（自定义）`
    select.appendChild(option)
  }
  if (found) select.value = data.current
  else if (data.current) select.value = '__current__'
  else if (select.options.length > 0) select.value = select.options[0].value
  updatePermissionDescription()
  return true
}

function setPermissionApplyDisabled(disabled) {
  const button = $('#permissionApplyBtn')
  if (button) button.disabled = disabled
}

async function openPermissionSheet() {
  const current = state.current
  if (!current) return
  if (current.terminalError) {
    showToast('会话不可用，无法切换权限预设')
    return
  }
  if (!current.permissionData) {
    await loadPermissionState(current, { showToastOnError: true })
    if (state.current !== current || !current.permissionData) return
  }
  if (!current.permissionData) return
  openSheet('permissionSheet')
  populatePermissionSheet()
}

async function applyPermissionSelection() {
  const current = state.current
  const select = $('#permissionSelect')
  if (!current || !select) return
  const preset = select.value
  if (!preset || preset === '__current__') {
    showPermissionError('请选择一个权限预设')
    return
  }
  if (current.permissionData?.current === preset) {
    closeSheets()
    return
  }
  const button = $('#permissionApplyBtn')
  if (!button || button.disabled) return
  button.disabled = true
  const originalLabel = button.textContent
  button.textContent = '应用中…'
  hidePermissionError()
  try {
    const result = await api(`/sessions/${encodeURIComponent(current.sessionId)}/permission`, {
      method: 'POST',
      body: { preset },
    })
    if (state.current !== current) return
    if (current.permissionData) {
      current.permissionData = {
        ...current.permissionData,
        current: typeof result?.selected === 'string' ? result.selected : preset,
      }
    }
    const selected = current.permissionData?.options?.find(item => item.value === current.permissionData?.current)
    renderPermissionSummary()
    closeSheets()
    showToast(`已切换权限：${selected?.name || current.permissionData?.current || preset}`)
  } catch (error) {
    showPermissionError(error.message || '切换权限预设失败')
  } finally {
    button.disabled = false
    button.textContent = originalLabel
  }
}

// ---------------------------------------------------------------------------
// Conversation actions (rename, archive) and plugin browser
// ---------------------------------------------------------------------------

async function renameCurrentSession() {
  const current = state.current
  if (!current) return
  closeSheets()
  const before = current.title || ''
  const answer = window.prompt('新的对话标题', before)
  if (answer === null) return
  const title = answer.trim()
  if (!title) {
    showToast('标题不能为空')
    return
  }
  try {
    await api(`/sessions/${encodeURIComponent(current.sessionId)}/rename`, {
      method: 'POST',
      body: { title },
    })
    if (state.current === current) {
      current.title = title
      updateChatHeader()
      updateChatStatus()
    }
    const summary = state.sessions.find(item => item.sessionId === current.sessionId)
    if (summary) summary.title = title
    renderSessionList()
    showToast('已重命名')
  } catch (error) {
    showToast(error.message || '重命名失败')
  }
}

async function archiveCurrentSession() {
  const current = state.current
  if (!current) return
  closeSheets()
  const confirmed = window.confirm('归档这个对话？\n归档后会从最近会话列表中移除。')
  if (!confirmed) return
  try {
    await api(`/sessions/${encodeURIComponent(current.sessionId)}/archive`, {
      method: 'POST',
      body: {},
    })
    state.sessions = state.sessions.filter(item => item.sessionId !== current.sessionId)
    if (state.current === current) leaveChat()
    showToast('对话已归档')
  } catch (error) {
    showToast(error.message || '归档失败')
  }
}

function pluginRowState(row) {
  if (row.enabled === false) return { text: '已关闭', className: '' }
  if (row.phase === 'failed') return { text: '加载失败', className: 'is-error' }
  if (row.phase === 'active') return { text: '运行中', className: 'is-enabled' }
  if (row.phase === 'loading') return { text: '加载中', className: '' }
  if (row.phase === 'pending') return { text: '等待加载', className: '' }
  if (row.phase === 'unloading') return { text: '卸载中', className: '' }
  if (row.enabled === true) return { text: '已启用', className: 'is-enabled' }
  return { text: '—', className: '' }
}

function buildPluginCard(bundle) {
  const card = document.createElement('article')
  card.className = `plugin-card${bundle.enabled ? ' is-enabled' : ''}`

  const head = document.createElement('div')
  head.className = 'plugin-card-head'
  const titles = document.createElement('div')
  titles.className = 'plugin-card-titles'
  const title = document.createElement('h3')
  title.className = 'plugin-title'
  title.textContent = bundle.title || bundle.name
  const id = document.createElement('p')
  id.className = 'plugin-id'
  id.textContent = `${bundle.name}${bundle.version ? ` · v${bundle.version}` : ''}`
  titles.append(title, id)
  head.appendChild(titles)

  const badges = document.createElement('div')
  badges.className = 'plugin-badges'
  const addBadge = (text, className = '') => {
    const badge = document.createElement('span')
    badge.className = `plugin-badge${className ? ` ${className}` : ''}`
    badge.textContent = text
    badges.appendChild(badge)
  }
  if (bundle.enabled) addBadge('已启用', 'is-enabled')
  else if (bundle.installed) addBadge('已安装 · 未启用', 'is-installed')
  else addBadge('未安装')
  if (bundle.official) addBadge('官方')
  if (bundle.error) addBadge('异常', 'is-error')
  head.appendChild(badges)
  card.appendChild(head)

  if (bundle.description) {
    const description = document.createElement('p')
    description.className = 'plugin-desc'
    description.textContent = bundle.description
    card.appendChild(description)
  }
  if (bundle.error) {
    const error = document.createElement('p')
    error.className = 'plugin-error'
    error.textContent = bundle.error.message || bundle.error.code || '插件信息读取失败'
    card.appendChild(error)
  }
  if (Array.isArray(bundle.rows) && bundle.rows.length > 0) {
    const details = document.createElement('details')
    details.className = 'plugin-rows'
    const summary = document.createElement('summary')
    summary.textContent = `插件条目 · ${bundle.rows.length}`
    details.appendChild(summary)
    for (const row of bundle.rows) {
      const rowEl = document.createElement('div')
      rowEl.className = 'plugin-row'
      const dot = document.createElement('span')
      const status = pluginRowState(row)
      dot.className = `plugin-row-dot${status.className ? ` ${status.className}` : ''}`
      const info = document.createElement('div')
      info.className = 'plugin-row-info'
      const name = document.createElement('div')
      name.className = 'plugin-row-name'
      name.textContent = row.title || row.moduleName
      const module = document.createElement('div')
      module.className = 'plugin-row-module'
      module.textContent = row.moduleName
      info.append(name, module)
      const stateLabel = document.createElement('span')
      stateLabel.className = `plugin-row-state${status.className === 'is-error' ? ' is-error' : ''}`
      stateLabel.textContent = status.text
      rowEl.append(dot, info, stateLabel)
      details.appendChild(rowEl)
    }
    card.appendChild(details)
  }
  return card
}

function renderPlugins() {
  const body = $('#pluginsBody')
  if (!body) return
  const meta = $('#pluginsMeta')
  const count = $('#pluginsCount')
  const data = state.plugins
  const query = String($('#pluginsSearch')?.value || '').trim().toLowerCase()
  if (!data) {
    if (meta) meta.textContent = state.pluginsLoading ? '读取中…' : state.pluginsError ? '读取失败' : '—'
    if (count) count.textContent = ''
    body.innerHTML = state.pluginsError
      ? `<div class="plugins-state is-error">${esc(state.pluginsError)}<br><button class="text-btn" type="button" data-plugins-retry="1">重试</button></div>`
      : '<div class="plugins-state">正在读取插件…</div>'
    return
  }
  const bundles = Array.isArray(data.bundles) ? data.bundles : []
  const summary = data.summary || { total: bundles.length, enabled: 0, installed: 0, runtime: 0 }
  if (meta) meta.textContent = `已启用 ${summary.enabled} · 已安装 ${summary.installed} · 运行条目 ${summary.runtime}`
  const filtered = bundles.filter(bundle => {
    if (!query) return true
    const haystack = [
      bundle.title, bundle.name, bundle.description,
      ...(bundle.rows || []).flatMap(row => [row.title, row.moduleName]),
    ].join(' ').toLowerCase()
    return haystack.includes(query)
  })
  if (count) count.textContent = query ? `${filtered.length}/${bundles.length}` : `${bundles.length} 个包`
  body.replaceChildren()
  if (state.pluginsError) {
    const warning = document.createElement('div')
    warning.className = 'plugins-state is-error'
    warning.textContent = `刷新失败：${state.pluginsError}`
    body.appendChild(warning)
  }
  if (filtered.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'plugins-state'
    empty.textContent = query ? '没有匹配的插件。' : '当前没有可显示的插件。'
    body.appendChild(empty)
    return
  }
  let lastGroup = ''
  const groupLabels = { enabled: '已启用', off: '已安装 · 未启用', available: '内置可选 / 未安装' }
  for (const bundle of filtered) {
    const group = bundle.enabled ? 'enabled' : bundle.installed ? 'off' : 'available'
    if (group !== lastGroup) {
      const heading = document.createElement('div')
      heading.className = 'plugin-section-title'
      heading.textContent = groupLabels[group]
      body.appendChild(heading)
      lastGroup = group
    }
    body.appendChild(buildPluginCard(bundle))
  }
}

async function loadPlugins(force = false) {
  if (state.pluginsRequest && !force) return state.pluginsRequest
  if (state.pluginsLoading && !force) return
  state.pluginsLoading = true
  state.pluginsError = ''
  renderPlugins()
  const request = (async () => {
    try {
      const data = await api('/plugins')
      state.plugins = data
      state.pluginsError = ''
    } catch (error) {
      if (!(error instanceof ApiError && error.code === 'auth/required')) {
        state.pluginsError = error.message || '读取插件失败'
      }
    } finally {
      state.pluginsLoading = false
      state.pluginsRequest = null
      if (!$('#pluginsView')?.hidden) renderPlugins()
    }
  })()
  state.pluginsRequest = request
  return request
}

function openPluginsView() {
  if (!state.auth) return
  closeSheets()
  closeTokenView()
  $('#pluginsSearch').value = ''
  $('#pluginsView').hidden = false
  document.body.classList.add('plugins-open')
  if (!state.plugins) void loadPlugins()
  else renderPlugins()
}

function closePluginsView() {
  const view = $('#pluginsView')
  if (view) view.hidden = true
  document.body.classList.remove('plugins-open')
}

// ---------------------------------------------------------------------------
// Token ledger — compact mobile summary from the dsh-token-ledger plugin
// ---------------------------------------------------------------------------

function tokenRangeLabel(range) {
  if (range === 'all' || range === 0) return '全部'
  const days = Number(range) || 30
  return `近 ${days} 天`
}

function tokenRangeDates(range) {
  if (!range || !range.from || !range.to) return '全部历史'
  return `${range.from} → ${range.to}`
}

function formatTokenInteger(value) {
  const n = Math.round(Number(value) || 0)
  try { return n.toLocaleString('en-US') } catch { return String(n) }
}

function formatTokenMoney(value, symbol = '¥') {
  const n = Number(value) || 0
  try {
    return `${symbol}${n.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
  } catch {
    return `${symbol}${n.toFixed(2)}`
  }
}

function openTokenView() {
  if (!state.auth) return
  closeSheets()
  closePluginsView()
  const view = $('#tokenView')
  if (!view) return
  view.hidden = false
  document.body.classList.add('plugins-open')
  document.title = 'Token 计费 · DSH 遥控'
  renderTokenView()
  void loadTokenLedger(true)
}

function closeTokenView() {
  const view = $('#tokenView')
  if (!view || view.hidden) return
  view.hidden = true
  if ($('#pluginsView')?.hidden !== false) document.body.classList.remove('plugins-open')
  updateDocumentTitle()
}

async function loadTokenLedger(force = false) {
  const token = state.token
  if (token.request && !force) return token.request
  const seq = ++token.seq
  token.loading = true
  token.error = ''
  if (!$('#tokenView').hidden) renderTokenView()
  const request = (async () => {
    try {
      const data = await api(`/token-ledger?days=${encodeURIComponent(token.range)}`)
      if (seq !== token.seq) return
      token.data = data
      token.error = ''
    } catch (error) {
      if (seq !== token.seq) return
      token.error = error.message || '读取 Token 计费失败'
    } finally {
      if (seq === token.seq) {
        token.loading = false
        token.request = null
        if (!$('#tokenView').hidden) renderTokenView()
      }
    }
  })()
  token.request = request
  return request
}

function renderTokenView() {
  const view = $('#tokenView')
  const body = $('#tokenBody')
  if (!view || !body || view.hidden) return
  const token = state.token
  const meta = $('#tokenMeta')
  for (const button of $$('#tokenRange [data-token-range]')) {
    const active = button.dataset.tokenRange === String(token.range)
    button.classList.toggle('is-active', active)
    button.setAttribute('aria-pressed', String(active))
  }
  body.setAttribute('aria-busy', token.loading ? 'true' : 'false')
  const data = token.data

  if (!data) {
    if (token.loading) {
      meta.textContent = '读取中…'
      body.innerHTML = '<div class="token-state"><span class="token-spinner" aria-hidden="true"></span><span>正在读取 Token 计费数据…</span></div>'
    } else if (token.error) {
      meta.textContent = '读取失败'
      body.innerHTML = `<div class="token-state token-state-error" role="alert"><strong>读取 Token 计费失败</strong><span>${esc(token.error)}</span><button class="token-retry-btn" type="button" data-token-retry>重试</button></div>`
    } else {
      meta.textContent = ''
      body.innerHTML = '<div class="token-state">点击刷新读取 Token 计费数据。</div>'
    }
    return
  }

  const totals = data.totals || {}
  const coverage = data.coverage || {}
  const range = data.range || {}
  const symbol = data.currencySymbol || '¥'
  const modelGroups = Array.isArray(data.groups) ? data.groups : []
  const sessions = Array.isArray(data.sessions) ? data.sessions : []
  const folded = Number(coverage.folded) || 0
  const totalCreations = Number(coverage.total) || 0
  const missing = Number(coverage.missing) || 0
  const metaParts = []
  if (data.generatedAt) metaParts.push(`更新于 ${formatClock(data.generatedAt)}`)
  if (totalCreations > 0) metaParts.push(`已统计 ${folded}/${totalCreations} 个会话`)
  meta.textContent = token.loading ? '正在刷新…' : metaParts.join(' · ') || ''

  const estInput = Number(totals.estimatedInputTokens) || 0
  const estOutput = Number(totals.estimatedOutputTokens) || 0
  const estCache = Number(totals.estimatedCacheReadTokens) || 0
  const estimatedTotal = estInput + estOutput + estCache
  const stats = [
    { label: '输入 Token', value: formatTokenCount(totals.inputTokens), sub: estInput > 0 ? `其中估算 ${formatTokenCount(estInput)}` : '' },
    { label: '输出 Token', value: formatTokenCount(totals.outputTokens), sub: estOutput > 0 ? `其中估算 ${formatTokenCount(estOutput)}` : '' },
    { label: '缓存读 Token', value: formatTokenCount(totals.cacheReadTokens), sub: estCache > 0 ? `其中估算 ${formatTokenCount(estCache)}` : (Number(totals.cacheWriteTokens) > 0 ? `缓存写 ${formatTokenCount(totals.cacheWriteTokens)}` : '') },
    { label: '调用次数', value: formatTokenInteger(totals.calls), sub: Number(totals.reasoningTokens) > 0 ? `推理 ${formatTokenCount(totals.reasoningTokens)}` : '' },
  ]
  let html = ''
  if (token.error) {
    html += `<div class="token-error-row" role="alert"><span>${esc(token.error)}</span><button class="token-retry-btn" type="button" data-token-retry>重试</button></div>`
  }
  html += `
    <section class="token-hero">
      <div class="token-hero-top">
        <div>
          <p class="eyebrow">TOTAL SPEND</p>
          <p class="token-total">${esc(formatTokenMoney(totals.cost, symbol))}</p>
          <p class="token-date-range">${esc(tokenRangeDates(range))}</p>
        </div>
        <span class="token-range-badge">${esc(tokenRangeLabel(range.days))}</span>
      </div>
      <div class="token-breakdown">
        <span>输入 ${esc(formatTokenMoney(totals.inputCost, symbol))}</span>
        <span>输出 ${esc(formatTokenMoney(totals.outputCost, symbol))}</span>
        <span>缓存读 ${esc(formatTokenMoney(totals.cacheReadCost, symbol))}</span>
      </div>
    </section>`
  if (Number(totals.calls) === 0) {
    html += '<div class="token-empty">这个时间范围内没有 Token 计费记录。</div>'
  }
  html += `<section class="token-stats" aria-label="Token 用量摘要">${stats.map(stat => `
    <div class="token-stat">
      <div class="token-stat-label">${esc(stat.label)}</div>
      <div class="token-stat-value">${esc(stat.value)}</div>
      ${stat.sub ? `<div class="token-stat-sub">${esc(stat.sub)}</div>` : ''}
    </div>`).join('')}
  </section>`
  if (totalCreations > 0) {
    html += `<p class="token-coverage">已统计 <strong>${esc(formatTokenInteger(folded))}</strong> / ${esc(formatTokenInteger(totalCreations))} 个会话${missing > 0 ? `，还有 ${esc(formatTokenInteger(missing))} 个尚未纳入` : ''}。</p>`
  }

  if (modelGroups.length > 0) {
    html += `<div class="token-section-head"><h3>按模型分账</h3><span>按花费排序 · ${modelGroups.length} 项</span></div>`
    html += modelGroups.map(group => `
      <article class="token-model">
        <div class="token-model-head">
          <span class="token-model-name">${esc(group.label || group.key || '未知模型')}</span>
          <span class="token-model-cost">${esc(formatTokenMoney(group.costTotal, symbol))}</span>
        </div>
        <p class="token-model-meta">${esc(formatTokenCount(group.inputTokens))} 输入 · ${esc(formatTokenCount(group.outputTokens))} 输出 · ${esc(formatTokenCount(group.cacheReadTokens))} 缓存读</p>
        <p class="token-model-meta">${esc(formatTokenInteger(group.calls))} 次调用 · ${esc(formatTokenInteger(group.sessionCount))} 个会话</p>
      </article>`).join('')
  }

  if (sessions.length > 0) {
    html += `<div class="token-section-head"><h3>会话花费</h3><span>范围里最近的会话</span></div>`
    html += `<div class="token-session-list">${sessions.map(session => `
      <article class="token-session">
        <div class="token-session-top">
          <span class="token-session-title">${esc(session.title || '未命名会话')}</span>
          <span class="token-session-cost">${esc(formatTokenMoney(session.costTotal, symbol))}</span>
        </div>
        <p class="token-session-meta">${esc(formatTokenCount(session.inputTokens))} 输入 · ${esc(formatTokenCount(session.outputTokens))} 输出 · ${esc(formatTokenInteger(session.calls))} 次 · ${esc(formatRelative(session.updatedAt))}</p>
      </article>`).join('')}</div>`
  }

  const notes = []
  if (estimatedTotal > 0) notes.push('带「估算」的 token 是供应商未回传 usage 时的估算值，不是账单真值。')
  if (data.estimateNote) notes.push(String(data.estimateNote))
  if (notes.length) html += `<div class="token-notes">${notes.map(note => `<p>${esc(note)}</p>`).join('')}</div>`
  html += '<p class="token-source">数据来自桌面端 Token 计费插件 dsh-token-ledger（只读摘要）；统计口径与单价以桌面端设置为准。</p>'
  body.innerHTML = html
}

// ---------------------------------------------------------------------------
// Browser notifications (Web Push through a service worker)
// ---------------------------------------------------------------------------

function withTimeout(promise, ms, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message || '操作超时')), ms)
    Promise.resolve(promise).then(value => { clearTimeout(timer); resolve(value) }, error => { clearTimeout(timer); reject(error) })
  })
}

function urlBase64ToUint8Array(value) {
  const padding = '='.repeat((4 - String(value).length % 4) % 4)
  const base64 = (String(value) + padding).replace(/-/g, '+').replace(/_/g, '/')
  const raw = atob(base64)
  const bytes = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i)
  return bytes
}

function updateNotifyUi() {
  const push = state.push
  const button = $('#notifyBtn')
  if (button) {
    button.hidden = !push.supported
    button.classList.toggle('is-on', Boolean(push.enabled))
    button.setAttribute('aria-pressed', String(Boolean(push.enabled)))
    const label = push.busy ? '正在处理通知设置' : push.enabled ? '关闭通知' : '开启通知'
    button.setAttribute('aria-label', label)
    button.title = label
  }
  const summary = $('#menuNotifySummary')
  if (summary) {
    summary.textContent = !push.supported
      ? '当前浏览器不支持通知'
      : push.busy ? '处理中…' : push.enabled
        ? (push.localOnly ? '已开启（页面保持打开时）' : '已开启，后台会提醒')
        : '未开启'
  }
}

async function initPushNotifications() {
  const push = state.push
  if (push.initialized) return
  push.initialized = true
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    push.supported = false
    updateNotifyUi()
    return
  }
  try {
    const config = await api('/push/config')
    if (!config?.enabled || !config.publicKey) {
      push.supported = false
      updateNotifyUi()
      return
    }
    push.supported = true
    push.publicKey = String(config.publicKey)
    push.permission = Notification.permission
    const registration = await navigator.serviceWorker.register('/sw.js', { scope: '/' })
    push.registration = await navigator.serviceWorker.ready.catch(() => registration)
    let subscription = null
    try { subscription = await push.registration.pushManager.getSubscription() } catch {}
    if (subscription && Notification.permission === 'granted') {
      push.enabled = true
      push.localOnly = false
      // Re-sync an existing browser subscription: it may have been removed by
      // a key rotation while the browser still holds it.
      try { await api('/push/subscribe', { method: 'POST', body: { subscription: subscription.toJSON() } }) } catch {}
    } else if (Notification.permission === 'granted' && localStorage.getItem('dsh-phone-remote-notify') === '1') {
      // Permission survived but the browser push service did not. Keep the
      // page-open notification mode meaningful across reloads.
      push.enabled = true
      push.localOnly = true
    }
  } catch (error) {
    push.initialized = false
    push.permission = 'default'
    console.warn('初始化通知失败', error)
  }
  updateNotifyUi()
}

async function showLocalNotification({ title, body, tag, url }) {
  const push = state.push
  if (!push.enabled || !push.localOnly) return
  if (document.visibilityState === 'visible') return
  try {
    let registration = push.registration
    if (!registration) registration = await navigator.serviceWorker.getRegistration()
    if (registration?.showNotification) {
      await registration.showNotification(title || 'DSH 手机遥控', {
        body: body || '',
        icon: '/icon-192.png',
        badge: '/icon-192.png',
        ...(tag ? { tag, renotify: true } : {}),
        data: { url: url || '/' },
      })
    } else if (Notification.permission === 'granted') {
      new Notification(title || 'DSH 手机遥控', { body: body || '', icon: '/icon-192.png', ...(tag ? { tag } : {}), data: { url: url || '/' } })
    }
  } catch {}
}

async function togglePushNotifications() {
  const push = state.push
  if (push.busy) return
  if (!push.supported) {
    showToast('当前浏览器不支持通知；iPhone 可先添加到主屏幕再开启')
    return
  }
  push.busy = true
  updateNotifyUi()
  try {
    if (push.enabled) {
      const registration = push.registration || await navigator.serviceWorker.getRegistration()
      const subscription = registration ? await registration.pushManager.getSubscription() : null
      if (subscription) {
        try { await api('/push/unsubscribe', { method: 'POST', body: { endpoint: subscription.endpoint } }) } catch {}
        try { await subscription.unsubscribe() } catch {}
      }
      push.enabled = false
      push.localOnly = false
      try { localStorage.removeItem('dsh-phone-remote-notify') } catch {}
      showToast('通知已关闭')
      return
    }
    let permission = Notification.permission
    if (permission !== 'granted') permission = await Notification.requestPermission()
    push.permission = permission
    if (permission !== 'granted') {
      showToast(permission === 'denied' ? '通知权限已被浏览器拒绝，请在站点设置中允许通知' : '没有获得通知权限')
      return
    }
    const registration = push.registration || await navigator.serviceWorker.register('/sw.js', { scope: '/' })
    push.registration = await navigator.serviceWorker.ready.catch(() => registration)
    // From this point on, page-open notifications work without any push
    // service. Web Push is an optional upgrade for background delivery.
    push.enabled = true
    push.localOnly = true
    try { localStorage.setItem('dsh-phone-remote-notify', '1') } catch {}
    updateNotifyUi()
    let pushWorked = false
    try {
      const config = await api('/push/config')
      if (!config?.enabled || !config.publicKey) throw new Error('当前 DSH 未启用浏览器推送')
      push.publicKey = String(config.publicKey)
      let subscription = await push.registration.pushManager.getSubscription()
      if (!subscription) {
        subscription = await withTimeout(push.registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(push.publicKey),
        }), 10000, '浏览器推送服务响应超时')
      }
      await api('/push/subscribe', { method: 'POST', body: { subscription: subscription.toJSON() } })
      push.localOnly = false
      pushWorked = true
      try { await api('/push/test', { method: 'POST', body: {} }) } catch {}
    } catch (pushError) {
      // Keep page-open notifications enabled. This is the useful fallback
      // where the browser push service is unavailable (e.g. some networks or
      // non-installed mobile browsers).
      console.warn('浏览器后台推送不可用，使用页面内通知', pushError)
    }
    showToast(pushWorked ? '通知已开启，已发送测试通知' : '已开启页面通知；浏览器后台推送不可用，页面保持打开时仍会提醒')
  } catch (error) {
    let message = error.message || '设置通知失败'
    if (/push service|permission|not allowed|denied/i.test(message)) {
      message += '；如果使用 iPhone，请先把页面添加到主屏幕再开启通知'
    }
    showToast(message)
  } finally {
    push.busy = false
    updateNotifyUi()
  }
}

// ---------------------------------------------------------------------------
// Sheets and events
// ---------------------------------------------------------------------------

function openSheet(id) {
  closeSheets()
  hideCommandMenu()
  $('#sheetBackdrop').hidden = false
  $(`#${id}`).hidden = false
}

function closeSheets() {
  $('#sheetBackdrop').hidden = true
  $('#newSheet').hidden = true
  $('#menuSheet').hidden = true
  $('#modelSheet').hidden = true
  $('#permissionSheet').hidden = true
  $('#teamSheet').hidden = true
  $('#subagentSheet').hidden = true
  const contextSheet = $('#contextSheet')
  if (contextSheet) contextSheet.hidden = true
  const contextButton = $('#contextMeterBtn')
  if (contextButton) contextButton.setAttribute('aria-expanded', 'false')
}

function openContextSheet() {
  if (!contextOccupancyOf(state.current)) return
  closeSheets()
  renderContextSheet()
  openSheet('contextSheet')
  const button = $('#contextMeterBtn')
  if (button) button.setAttribute('aria-expanded', 'true')
}

function openMenuSheet() {
  if (!state.current) return
  openSheet('menuSheet')
  renderPermissionSummary()
  if (!state.current.permissionLoading) {
    void loadPermissionState(state.current, { force: Boolean(state.current.permissionData) })
  }
  renderTeamSummary()
  if (!state.current.teamLoading) {
    void loadTeamState(state.current, { force: Boolean(state.current.teamData) })
  }
  renderSubagentSummary()
  if (!state.current.subagentLoading) {
    void loadSubagentState(state.current, { force: Boolean(state.current.subagentSettings) })
  }
}

function syncViewport() {
  const viewport = window.visualViewport
  const height = Math.max(240, Math.round(viewport ? viewport.height : window.innerHeight))
  const top = viewport ? Math.max(0, Math.round(viewport.offsetTop)) : 0
  const root = document.documentElement
  root.style.setProperty('--app-height', `${height}px`)
  root.style.setProperty('--app-top', `${top}px`)
  // How much of the layout viewport is hidden under the keyboard (or other
  // visual-viewport reduction). Bottom sheets and toasts use this to stay
  // above the keyboard on browsers that do not resize the layout viewport.
  const layoutHeight = window.innerHeight || height
  const keyboardInset = viewport ? Math.max(0, Math.round(layoutHeight - viewport.height - viewport.offsetTop)) : 0
  root.style.setProperty('--keyboard-inset', `${keyboardInset}px`)
  if (state.view === 'chat' && state.current) {
    requestAnimationFrame(() => {
      if (state.view !== 'chat' || !state.current) return
      updateScrollButton()
      if (document.activeElement === $('#composerInput')) {
        scrollToBottom($('#transcript'), false)
      }
    })
  }
}

function installEvents() {
  syncViewport()
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', syncViewport)
    window.visualViewport.addEventListener('scroll', syncViewport)
  }
  window.addEventListener('resize', syncViewport)
  window.addEventListener('orientationchange', () => {
    setTimeout(syncViewport, 120)
    setTimeout(syncViewport, 420)
  })
  $('#composerInput').addEventListener('focus', () => {
    setTimeout(syncViewport, 120)
    setTimeout(syncViewport, 420)
    updateCommandMenu()
  })
  $('#loginForm').addEventListener('submit', submitLogin)
  $('#refreshBtn').addEventListener('click', () => { void refreshBootstrap(true) })
  $('#notifyBtn').addEventListener('click', () => { void togglePushNotifications() })
  $('#pluginsBtn').addEventListener('click', openPluginsView)
  $('#pluginsCloseBtn').addEventListener('click', closePluginsView)
  $('#pluginsRefreshBtn').addEventListener('click', () => { void loadPlugins(true) })
  $('#pluginsSearch').addEventListener('input', renderPlugins)
  $('#pluginsBody').addEventListener('click', event => {
    if (event.target.closest('[data-plugins-retry]')) void loadPlugins(true)
  })
  $('#tokenEntryBtn').addEventListener('click', openTokenView)
  $('#tokenCloseBtn').addEventListener('click', closeTokenView)
  $('#tokenRefreshBtn').addEventListener('click', () => { void loadTokenLedger(true) })
  $('#tokenRange').addEventListener('click', event => {
    const button = event.target.closest('[data-token-range]')
    if (!button || state.token.range === button.dataset.tokenRange) return
    state.token.range = button.dataset.tokenRange
    state.token.data = null
    state.token.error = ''
    void loadTokenLedger(true)
  })
  $('#tokenBody').addEventListener('click', event => {
    if (event.target.closest('[data-token-retry]')) void loadTokenLedger(true)
  })
  $('#queueToggleBtn').addEventListener('click', toggleQueueCollapsed)
  $('#queueList').addEventListener('click', event => {
    const button = event.target.closest('[data-queue-action]')
    if (!button) return
    const action = button.dataset.queueAction
    if (action === 'edit') { beginQueueEdit(button.dataset.queueId); return }
    if (action === 'cancel-edit') { cancelQueueEdit(); return }
    if (action === 'save-edit') { void saveQueueEdit(button.dataset.queueId); return }
    void updateQueueItem(state.current, button.dataset.queueId, action)
  })
  $('#queueList').addEventListener('input', event => {
    const input = event.target.closest('[data-queue-edit-input]')
    if (!input) return
    const current = state.current
    if (!current?.queueEditing || current.queueEditing.id !== input.dataset.queueId) return
    current.queueEditing.text = input.value
    const save = $('#queueList [data-queue-action="save-edit"]')
    if (save) save.disabled = !input.value.trim()
  })
  $('#queueList').addEventListener('keydown', event => {
    const input = event.target.closest('[data-queue-edit-input]')
    if (!input) return
    if (event.key === 'Escape') {
      event.preventDefault()
      cancelQueueEdit()
    } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      void saveQueueEdit(input.dataset.queueId)
    }
  })
  $('#questionBody').addEventListener('change', event => {
    const input = event.target.closest('input[type="radio"], input[type="checkbox"]')
    if (!input) return
    const card = input.closest('.question-item')
    if (input.type === 'radio' && card) {
      const custom = card.querySelector('.question-custom')
      if (custom) custom.value = ''
    }
    hideQuestionError()
  })
  $('#questionBody').addEventListener('input', event => {
    if (!event.target.matches('.question-custom')) return
    const card = event.target.closest('.question-item')
    const quiz = pendingQuestionForCurrent()
    if (!card || !quiz) return
    const question = quiz.questions[Number(card.dataset.questionIndex)]
    if (!question || question.multiSelect) return
    if (event.target.value.trim()) {
      for (const input of card.querySelectorAll('input[type="radio"]:checked, input[type="checkbox"]:checked')) {
        input.checked = false
      }
    }
    hideQuestionError()
  })
  $('#questionSubmitBtn').addEventListener('click', () => { void submitQuestion(false) })
  $('#questionSkipBtn').addEventListener('click', () => { void submitQuestion(true) })
  $('#approvalAllowBtn').addEventListener('click', () => { void submitApproval('allowed-once') })
  $('#approvalRejectBtn').addEventListener('click', () => { void submitApproval('rejected') })
  $('#historyLoadBtn').addEventListener('click', () => { void loadOlderMessages() })
  $('#newBtn').addEventListener('click', openNewSheet)
  $('#emptyNewBtn').addEventListener('click', openNewSheet)
  $('#listNoticeRetry').addEventListener('click', () => { void refreshBootstrap(true) })
  $('#logoutBtn').addEventListener('click', () => { void logout() })
  $('#sessionList').addEventListener('click', event => {
    const button = event.target.closest('[data-session-id]')
    if (!button) return
    void enterChat(button.dataset.sessionId, { pushState: true })
  })
  $('#backBtn').addEventListener('click', goBack)
  $('#chatInfoToggleBtn').addEventListener('click', toggleChatInfoCollapsed)
  $('#chatMenuBtn').addEventListener('click', openMenuSheet)
  $('#chatModelBtn').addEventListener('click', () => { void openModelSheet() })
  $('#menuModelBtn').addEventListener('click', () => {
    closeSheets()
    void openModelSheet()
  })
  $('#menuPermissionBtn').addEventListener('click', () => {
    closeSheets()
    void openPermissionSheet()
  })
  $('#menuTeamBtn').addEventListener('click', () => { void openTeamSheet() })
  $('#menuSubagentBtn').addEventListener('click', () => { void openSubagentSheet() })
  $('#menuTokenBtn').addEventListener('click', () => { closeSheets(); openTokenView() })
  $('#menuNotifyBtn').addEventListener('click', () => { closeSheets(); void togglePushNotifications() })
  $('#teamCancelBtn').addEventListener('click', closeSheets)
  $('#teamApplyBtn').addEventListener('click', () => { void applyTeamSetting() })
  $('#subagentCancelBtn').addEventListener('click', closeSheets)
  $('#subagentApplyBtn').addEventListener('click', () => { void applySubagentSettings() })
  $('#teamSubagentList').addEventListener('click', event => {
    const button = event.target.closest('[data-subagent-id]')
    if (!button) return
    closeSheets()
    void enterChat(button.dataset.subagentId, { pushState: true })
  })
  $('#permissionSelect').addEventListener('change', () => {
    hidePermissionError()
    updatePermissionDescription()
  })
  $('#permissionCancelBtn').addEventListener('click', closeSheets)
  $('#permissionApplyBtn').addEventListener('click', () => { void applyPermissionSelection() })
  $('#modelSelect').addEventListener('change', () => {
    hideModelError()
    updateModelSheetFields()
  })
  $('#effortSelect').addEventListener('change', () => {
    hideModelError()
    updateEffortDescription()
  })
  $('#modelCancelBtn').addEventListener('click', closeSheets)
  $('#modelApplyBtn').addEventListener('click', () => { void applyModelSelection() })
  $('#menuCloseBtn').addEventListener('click', closeSheets)
  $('#menuRenameBtn').addEventListener('click', () => { void renameCurrentSession() })
  $('#menuArchiveBtn').addEventListener('click', () => { void archiveCurrentSession() })
  $('#menuRefreshBtn').addEventListener('click', () => {
    closeSheets()
    reconnectStream()
    showToast('正在刷新对话')
  })
  $('#menuLogoutBtn').addEventListener('click', () => {
    closeSheets()
    void logout()
  })
  $('#newCancelBtn').addEventListener('click', closeSheets)
  $('#newCreateBtn').addEventListener('click', () => { void createSession() })
  $('#workspaceSelect').addEventListener('change', toggleCustomCwd)
  $('#sheetBackdrop').addEventListener('click', closeSheets)
  $('#contextMeterBtn').addEventListener('click', openContextSheet)
  $('#contextCloseBtn').addEventListener('click', closeSheets)
  $('#fileCloseBtn').addEventListener('click', closeFileViewer)
  $('#fileZoomOut').addEventListener('click', () => setFileZoom(fileViewer.zoom - FILE_ZOOM_STEP))
  $('#fileZoomIn').addEventListener('click', () => setFileZoom(fileViewer.zoom + FILE_ZOOM_STEP))
  $('#fileZoomReset').addEventListener('click', () => setFileZoom(1))
  $('#fileCopyTextBtn').addEventListener('click', () => { void copyFileText() })
  $('#fileMarkdownToggleBtn').addEventListener('click', () => {
    if (fileViewer.info?.kind !== 'markdown' || !fileViewer.markdownNode) return
    fileViewer.markdownMode = fileViewer.markdownMode === 'source' ? 'rendered' : 'source'
    const next = buildMarkdownFileNode(fileViewer.rawText)
    fileViewer.markdownNode.replaceWith(next)
    fileViewer.markdownNode = next
    updateFileZoomUi()
  })
  const fileBody = $('#fileViewerBody')
  fileBody.addEventListener('click', event => {
    const target = event.target.closest('[data-file-path]')
    if (!target) return
    event.preventDefault()
    const path = target.dataset.filePath
    if (!path) return
    void openFilePreview({
      path,
      name: target.dataset.fileName || basename(path),
      description: target.dataset.fileDescription || '',
    })
  })
  fileBody.addEventListener('touchstart', event => {
    if (!fileViewer.zoomable || event.touches.length !== 2) return
    const [a, b] = event.touches
    const distance = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)
    if (distance < 4) return
    fileViewer.pinch = { zoom: fileViewer.zoom, distance }
    event.preventDefault()
  }, { passive: false })
  fileBody.addEventListener('touchmove', event => {
    if (!fileViewer.zoomable || !fileViewer.pinch || event.touches.length !== 2) return
    const [a, b] = event.touches
    const distance = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)
    if (distance < 4) return
    event.preventDefault()
    const rect = fileBody.getBoundingClientRect()
    setFileZoom(
      fileViewer.pinch.zoom * (distance / fileViewer.pinch.distance),
      (a.clientX + b.clientX) / 2 - rect.left,
      (a.clientY + b.clientY) / 2 - rect.top,
    )
  }, { passive: false })
  const endPinch = event => {
    if (event.touches.length < 2) fileViewer.pinch = null
  }
  fileBody.addEventListener('touchend', endPinch, { passive: true })
  fileBody.addEventListener('touchcancel', endPinch, { passive: true })
  // Safari may still try to zoom the whole page with its legacy gesture events.
  // The file viewer owns pinch zoom instead.
  for (const eventName of ['gesturestart', 'gesturechange']) {
    fileBody.addEventListener(eventName, event => {
      if (fileViewer.zoomable) event.preventDefault()
    }, { passive: false })
  }
  $('#transcript').addEventListener('click', event => {
    const target = event.target.closest('[data-file-path]')
    if (!target) return
    event.preventDefault()
    const path = target.dataset.filePath
    if (!path) return
    void openFilePreview({
      path,
      name: target.dataset.fileName || basename(path),
      description: target.dataset.fileDescription || '',
    })
  })

  $('#composerInput').addEventListener('input', () => {
    autoResizeComposer()
    updateComposer()
    updateCommandMenu()
  })
  $('#commandMenu').addEventListener('mousedown', event => event.preventDefault())
  $('#commandMenu').addEventListener('click', event => {
    const button = event.target.closest('[data-command]')
    if (button) chooseCommand(button.dataset.command)
  })
  document.addEventListener('pointerdown', event => {
    if (!event.target.closest('#commandMenu') && !event.target.closest('#composerInput')) {
      hideCommandMenu()
    }
  })
  $('#composerInput').addEventListener('keydown', event => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      void sendMessage()
    }
  })
  $('#sendBtn').addEventListener('click', () => { void sendMessage() })
  $('#stopBtn').addEventListener('click', () => { void stopTurn() })
  $('#attachBtn').addEventListener('click', () => $('#imageInput').click())
  $('#imageInput').addEventListener('change', event => {
    const files = event.target.files
    void handlePickedFiles(files)
    event.target.value = ''
  })
  $('#filePreviews').addEventListener('click', event => {
    const button = event.target.closest('[data-file-action]')
    if (!button) return
    const index = Number(button.dataset.fileIndex)
    if (button.dataset.fileAction === 'remove') removeFile(index)
    else if (button.dataset.fileAction === 'cancel') cancelFileUpload(index)
    else if (button.dataset.fileAction === 'retry') void retryFileUpload(index)
  })
  $('#imagePreviews').addEventListener('click', event => {
    const button = event.target.closest('[data-image-index]')
    if (!button) return
    removeImage(Number(button.dataset.imageIndex))
  })
  $('#modeRow').addEventListener('click', event => {
    const button = event.target.closest('[data-mode]')
    if (!button) return
    state.mode = button.dataset.mode === 'steer' ? 'steer' : 'queue'
    updateComposer()
  })
  $('#connectionBar').addEventListener('click', () => {
    if (state.current?.terminalError) goBack()
  })
  $('#transcript').addEventListener('scroll', () => updateScrollButton(), { passive: true })
  $('#scrollBottomBtn').addEventListener('click', () => {
    scrollToBottom($('#transcript'), true)
  })
  window.addEventListener('popstate', () => { void handlePopState() })
  document.addEventListener('visibilitychange', () => {
    if (state.current?.ws) sendSocketPresence(state.current.ws)
    if (document.hidden) return
    if (state.auth && state.view === 'list') void refreshBootstrap(false)
    if (state.auth && state.view === 'chat' && state.current && !state.current.terminalError) {
      if (!state.current.ws && !state.current.reconnectTimer) reconnectStream()
    }
  })
  window.addEventListener('online', () => {
    if (state.auth && state.view === 'list') void refreshBootstrap(false)
  })
  window.addEventListener('resize', () => {
    if (state.view === 'chat') updateScrollButton()
  })
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape') closeSheets()
  })
  const themeMeta = document.querySelector('meta[name="theme-color"]')
  if (themeMeta && window.matchMedia) {
    const media = window.matchMedia('(prefers-color-scheme: light)')
    const updateThemeColor = () => { themeMeta.setAttribute('content', media.matches ? '#f3f6fc' : '#080b12') }
    updateThemeColor()
    if (media.addEventListener) media.addEventListener('change', updateThemeColor)
  }
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function boot() {
  installEvents()
  let pairKey = ''
  const hash = location.hash.startsWith('#') ? location.hash.slice(1) : location.hash
  if (hash.startsWith('k=')) {
    try { pairKey = decodeURIComponent(hash.slice(2)) } catch { pairKey = hash.slice(2) }
    clearPairHash()
  }
  let status
  try {
    status = await api('/auth/status', { skipAuthRedirect: true })
  } catch (error) {
    showView('login')
    showLoginError(error.message || '连接不上电脑端，请确认 DSH 正在运行')
    return
  }
  if (status?.device) state.device = String(status.device)
  if (status?.pairPageUrl) {
    const hint = $('#pairUrlHint')
    if (hint) hint.textContent = String(status.pairPageUrl)
  }
  if (!status?.authenticated) {
    if (pairKey) {
      try {
        await api('/auth/pair', { method: 'POST', body: { key: pairKey }, skipAuthRedirect: true })
        state.bootError = ''
        await enterApp()
      } catch (error) {
        showView('login')
        showLoginError(error.message || '配对失败，请重新扫码')
      }
      return
    }
    showView('login')
    return
  }
  await enterApp()
}

async function checkClientBuild() {
  if (!CLIENT_BUILD) return
  try {
    const response = await fetch('/api/client-version', { cache: 'no-store' })
    if (!response.ok) return
    const data = await response.json()
    if (data?.build && data.build !== CLIENT_BUILD) location.reload()
  } catch {}
}

window.setInterval(() => { if (!document.hidden) void checkClientBuild() }, 30_000)
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void checkClientBuild()
})

boot().catch(error => {
  console.error(error)
  showView('login')
  showLoginError(error?.message || '页面初始化失败')
})
