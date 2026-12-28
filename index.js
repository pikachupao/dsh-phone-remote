// dsh-phone-remote — control this DSH desktop from a phone on the LAN or over
// an optional public Cloudflare quick tunnel.
import { PhoneRemoteServer } from './src/server.js'

export const name = 'phone-remote'
export const inject = ['sessionController']

export function apply(ctx, config = {}) {
  ctx.effect(() => {
    let disposed = false
    const log = message => {
      const line = `[phone-remote] ${message}`
      try { ctx.logger?.info?.(message) } catch {}
      // The host process's stdout is captured by the Desktop app's logs.
      console.log(line)
    }
    const server = new PhoneRemoteServer(ctx, config, log)
    // The built-in DSH Web UI answers `ask_user_question` through this same
    // scoped waterfall. Go first so the phone can show the question card; the
    // handler still calls next() so the desktop UI remains a concurrent answerer.
    const stopQuestions = ctx.on(
      'user-questions/request',
      (request, next) => server.handleUserQuestion(request, next),
      { prepend: true },
    )
    const stopApprovals = ctx.on(
      'approval/request',
      (request, next) => server.handleApprovalRequest(request, next),
      { prepend: true },
    )
    server.init().catch(error => {
      if (!disposed) {
        const detail = error?.stack ?? error?.message ?? String(error)
        log(`启动失败：${error?.message ?? error}`)
        console.error(`[phone-remote] ${detail}`)
      }
    })
    return () => {
      disposed = true
      try { stopQuestions?.() } catch {}
      try { stopApprovals?.() } catch {}
      server.close().catch(error => log(`关闭失败：${error?.message ?? error}`))
    }
  }, 'phone-remote')
}
