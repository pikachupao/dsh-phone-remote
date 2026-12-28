// Compact, phone-friendly projections of durable DSH session events.
// The phone never receives raw system prompts, tool metadata, or giant streams.

function textOf(blocks) {
  if (!Array.isArray(blocks)) return ''
  const parts = []
  for (const block of blocks) {
    if (block && block.type === 'text' && typeof block.text === 'string' && block.text !== '') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function reasoningOf(blocks) {
  if (!Array.isArray(blocks)) return ''
  const parts = []
  for (const block of blocks) {
    if (block && block.type === 'reasoning' && typeof block.text === 'string' && block.text !== '') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function imageCount(blocks) {
  if (!Array.isArray(blocks)) return 0
  let count = 0
  for (const block of blocks) if (block && block.type === 'image') count += 1
  return count
}

function filesOf(blocks) {
  if (!Array.isArray(blocks)) return []
  const files = []
  for (const block of blocks) {
    if (!block || block.type !== 'file' || !block.attachment) continue
    const name = typeof block.attachment.name === 'string' ? block.attachment.name.trim() : ''
    files.push({
      name: clip(name || '文件', 240),
      bytes: Number.isFinite(Number(block.attachment.bytes)) ? Math.max(0, Number(block.attachment.bytes)) : 0,
    })
  }
  return files.slice(0, 20)
}

function clip(text, max) {
  const value = String(text ?? '')
  if (value.length <= max) return value
  return `${value.slice(0, max - 1)}…`
}

/** Keep only the wire fields of a provider/model/effort selection. */
export function normalizeSelection(value) {
  if (!value || typeof value !== 'object') return null
  const provider = typeof value.provider === 'string' ? value.provider.trim() : ''
  const model = typeof value.model === 'string' ? value.model.trim() : ''
  if (!provider || !model) return null
  const reasoningEffort = typeof value.reasoningEffort === 'string' && value.reasoningEffort.trim()
    ? value.reasoningEffort.trim()
    : undefined
  return { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
}

const TOOL_DETAIL_KEYS = [
  'command', 'cmd', 'file_path', 'path', 'pattern', 'query', 'url',
  'objective', 'title', 'description', 'prompt', 'skill', 'name', 'glob',
]

/** One-line human hint extracted before the argument JSON is clipped. */
function toolDetail(rawArgs) {
  let parsed
  try { parsed = JSON.parse(String(rawArgs ?? '')) } catch { parsed = null }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    for (const key of TOOL_DETAIL_KEYS) {
      if (typeof parsed[key] === 'string' && parsed[key].trim()) {
        return clip(parsed[key].replace(/\s+/g, ' ').trim(), 160)
      }
    }
    for (const value of Object.values(parsed)) {
      if (typeof value === 'string' && value.trim()) {
        return clip(value.replace(/\s+/g, ' ').trim(), 160)
      }
    }
  }
  const compact = String(rawArgs ?? '').replace(/\s+/g, ' ').trim()
  return compact ? clip(compact, 140) : ''
}

function turnEndError(reason) {
  if (reason?.kind !== 'error') return undefined
  const failure = reason.error
  if (typeof failure === 'string') return clip(failure, 500)
  if (typeof failure?.message === 'string') return clip(failure.message, 500)
  return '未知错误'
}

/**
 * Turn one durable Session event into one compact timeline record.
 * Uninteresting event types return null and are not sent to the phone.
 */
export function normalizeEvent(event) {
  if (!event || typeof event.type !== 'string') return null
  const data = event.data ?? {}
  const seq = event.seq
  const time = event.time

  switch (event.type) {
    case 'user/message': {
      if (data.source?.kind === 'goal' && Number(data.source.round) > 0) {
        return {
          type: 'goal-round',
          seq,
          time,
          round: Number(data.source.round),
          goalId: String(data.source.goalId ?? ''),
        }
      }
      if (data.source?.kind !== 'user') return null
      const blocks = data.content
      const images = imageCount(blocks)
      const files = filesOf(blocks)
      const text = clip(textOf(blocks), 30000)
      if (!text.trim() && images === 0 && files.length === 0) return null
      return { type: 'user', seq, time, text, images, files }
    }
    case 'assistant/message': {
      const blocks = data.message?.content
      const text = clip(textOf(blocks), 30000)
      const reasoning = clip(reasoningOf(blocks), 30000)
      // Keep reasoning even for tool-call steps. The phone renders it as a
      // collapsed "思考过程" row so intermediate thoughts are readable.
      if (!text.trim() && !reasoning.trim()) return null
      return { type: 'assistant', seq, time, text, reasoning }
    }
    case 'assistant/attempt':
      return { type: 'attempt', seq, time }
    case 'tool/call': {
      const name = String(data.name ?? 'tool')
      return {
        type: 'tool-call',
        seq,
        time,
        callId: String(data.callId ?? ''),
        name,
        detail: toolDetail(data.arguments),
        args: clip(data.arguments ?? '', 2500),
      }
    }
    case 'tool/result': {
      const blocks = data.message?.content
      return {
        type: 'tool-result',
        seq,
        time,
        callId: String(data.message?.toolCallId ?? ''),
        result: clip(textOf(blocks), 5000),
        images: imageCount(blocks),
        isError: Boolean(data.message?.isError || data.error),
      }
    }
    case 'turn/end':
      return {
        type: 'turn-end',
        seq,
        time,
        reasonKind: String(data.reason?.kind ?? 'completed'),
        errorMessage: turnEndError(data.reason),
      }
    case 'deliverables/presented': {
      const files = (Array.isArray(data.files) ? data.files : [])
        .filter(file => file && typeof file.path === 'string' && file.path.trim())
        .slice(0, 24)
        .map(file => ({
          path: clip(file.path, 4096),
          ...(typeof file.description === 'string' && file.description.trim()
            ? { description: clip(file.description, 800) }
            : {}),
        }))
      if (files.length === 0) return null
      return {
        type: 'deliverables',
        seq,
        time,
        turn: Number(data.turn ?? 0),
        callId: String(data.callId ?? ''),
        files,
      }
    }
    case 'command/run':
      return {
        type: 'command-run',
        seq,
        time,
        commandId: String(data.commandId ?? ''),
        name: String(data.name ?? ''),
        args: clip(typeof data.args === 'string' ? data.args : '', 4000),
      }
    case 'command/done':
      return {
        type: 'command-done',
        seq,
        time,
        commandId: String(data.commandId ?? ''),
        kind: data.kind === 'error' ? 'error' : 'success',
        text: clip(typeof data.text === 'string' ? data.text : '', 8000),
      }
    case 'session/title':
      return { type: 'title', seq, time, title: String(data.title ?? '') }
    case 'model/selection': {
      const selection = normalizeSelection(data)
      return selection ? { type: 'model', seq, time, selection } : null
    }
    default:
      return null
  }
}

function expandAssistantStream(records) {
  const chunks = []
  if (!Array.isArray(records)) return chunks
  for (const record of records) {
    if (!record || typeof record !== 'object') continue
    if (record.type === 'chunk') {
      if (record.chunk) chunks.push(record.chunk)
      continue
    }
    if (record.type === 'text-chunks') {
      for (const text of record.texts ?? []) {
        chunks.push({ type: 'text-delta', index: record.index, text })
      }
      continue
    }
    if (record.type === 'reasoning-chunks') {
      for (const text of record.texts ?? []) {
        chunks.push({ type: 'reasoning-delta', index: record.index, text })
      }
      continue
    }
    if (record.type === 'tool-call-chunks') {
      for (const argumentsDelta of record.args ?? []) {
        chunks.push({
          type: 'tool-call-delta',
          index: record.index,
          id: record.id,
          ...(Object.hasOwn(record, 'name') ? { name: record.name } : {}),
          argumentsDelta,
        })
      }
    }
  }
  return chunks
}

export function applyChunkToStream(stream, chunk) {
  if (!chunk || typeof chunk !== 'object') return
  if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
    stream.text += chunk.text
  } else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') {
    stream.reasoning += chunk.text
  }
}

/**
 * Summarize a Session's live assistant-stream baseline into the text generated
 * so far. The phone reconciles this baseline with its next dense chunk frames.
 */
export function summarizeAssistantStream(baseline) {
  if (!baseline || typeof baseline !== 'object') return null
  const attempt = baseline.activeAttempt
  if (!attempt) return null
  const stream = { text: '', reasoning: '' }
  for (const chunk of expandAssistantStream(attempt.stream)) applyChunkToStream(stream, chunk)
  return {
    attemptId: String(attempt.attemptId ?? ''),
    revision: Number(baseline.revision) || 0,
    text: stream.text,
    reasoning: stream.reasoning,
  }
}

function nonnegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

/** Whole-session turn/step timing totals exposed as the `sessionStats` projection. */
export function normalizeSessionStats(value) {
  if (!value || typeof value !== 'object') return null
  return {
    turns: nonnegativeNumber(value.turns),
    steps: nonnegativeNumber(value.steps),
    llmMs: nonnegativeNumber(value.llmMs),
    toolMs: nonnegativeNumber(value.toolMs),
    ttftMs: nonnegativeNumber(value.ttftMs),
    ttftSteps: nonnegativeNumber(value.ttftSteps),
    decodeMs: nonnegativeNumber(value.decodeMs),
    decodeTokens: nonnegativeNumber(value.decodeTokens),
  }
}

/** Whole-log provider token totals exposed as the `tokenUsage` projection. */
export function normalizeTokenUsage(value) {
  if (!value || typeof value !== 'object') return null
  const totals = value.totals && typeof value.totals === 'object' ? value.totals : value
  if (typeof totals.outputTokens !== 'number' && typeof totals.uncachedInputTokens !== 'number') return null
  return {
    uncachedInputTokens: nonnegativeNumber(totals.uncachedInputTokens),
    outputTokens: nonnegativeNumber(totals.outputTokens),
    cacheReadTokens: nonnegativeNumber(totals.cacheReadTokens),
    cacheWriteTokens: nonnegativeNumber(totals.cacheWriteTokens),
  }
}

/** Approximate next-request context occupancy exposed as the `contextPressure` projection. */
export function normalizeContextPressure(value) {
  if (!value || typeof value !== 'object') return null
  const pressureTokens = typeof value.pressureTokens === 'number' && Number.isFinite(value.pressureTokens) && value.pressureTokens >= 0
    ? value.pressureTokens : undefined
  const projectedTokens = typeof value.projectedTokens === 'number' && Number.isFinite(value.projectedTokens) && value.projectedTokens >= 0
    ? value.projectedTokens : undefined
  const contextWindow = typeof value.contextWindow === 'number' && Number.isFinite(value.contextWindow) && value.contextWindow > 0
    ? value.contextWindow : undefined
  if (pressureTokens === undefined && projectedTokens === undefined && contextWindow === undefined) return null
  return {
    ...(pressureTokens === undefined ? {} : { pressureTokens }),
    ...(projectedTokens === undefined ? {} : { projectedTokens }),
    ...(contextWindow === undefined ? {} : { contextWindow }),
  }
}

/** Heuristic composition of the next request exposed as the `contextBreakdown` projection. */
export function normalizeContextBreakdown(value) {
  if (!value || typeof value !== 'object') return null
  if (typeof value.systemTokens !== 'number' && typeof value.toolsTokens !== 'number' && typeof value.messageTokens !== 'number') return null
  return {
    systemTokens: nonnegativeNumber(value.systemTokens),
    toolsTokens: nonnegativeNumber(value.toolsTokens),
    messageTokens: nonnegativeNumber(value.messageTokens),
  }
}

/** Normalized assistant-stream frame fields the phone needs. */
export function normalizeAssistantFrame(frame) {
  if (!frame || typeof frame !== 'object') return null
  if (frame.type === 'start') {
    return {
      type: 'start',
      attemptId: String(frame.attemptId ?? ''),
      revision: Number(frame.revision) || 0,
    }
  }
  if (frame.type === 'chunk') {
    return {
      type: 'chunk',
      attemptId: String(frame.attemptId ?? ''),
      revision: Number(frame.revision) || 0,
      chunk: frame.chunk ?? null,
    }
  }
  if (frame.type === 'end') {
    return {
      type: 'end',
      attemptId: String(frame.attemptId ?? ''),
      revision: Number(frame.revision) || 0,
      outcomeKind: frame.outcome?.kind ?? 'abandoned',
    }
  }
  return null
}
