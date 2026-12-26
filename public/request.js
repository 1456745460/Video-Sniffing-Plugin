import { validUrl } from './media.js'

function pageFetch(task, url, headers, signal) {
  signal.throwIfAborted()
  const port = chrome.runtime.connect({ name: 'page-fetch' })
  let pending
  function close() {
    signal.removeEventListener('abort', close)
    port.disconnect()
    pending?.reject(Error('原播放页面已关闭或无法读取视频'))
    pending = null
  }
  signal.addEventListener('abort', close, { once: true })
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError
    close()
  })
  port.onMessage.addListener((data) => {
    pending?.resolve(data)
    pending = null
  })
  const receive = (message) =>
    new Promise((resolve, reject) => {
      pending = { resolve, reject }
      port.postMessage(message)
    })
  return receive({ tabId: task.tabId, documentId: task.documentId, url, headers }).then((info) => {
    if (info.status !== 200 && info.status !== 206) {
      close()
      if (info.status === 429 || info.status === 503) return new Response(null, info)
      throw Error('原页面请求失败 HTTP ' + info.status)
    }
    const body = new ReadableStream({
      async pull(controller) {
        const chunk = await receive({ read: true })
        if (chunk.done) {
          controller.close()
          close()
        } else {
          const bytes = Uint8Array.fromBase64
            ? Uint8Array.fromBase64(chunk.data)
            : Uint8Array.from(atob(chunk.data), (s) => s.charCodeAt(0))
          controller.enqueue(bytes)
        }
      },
      cancel: close,
    })
    const response = new Response(body, info)
    Object.defineProperty(response, 'url', { value: info.url })
    return response
  })
}

export function mediaRequest(task, signal, wait) {
  const pageOrigins = new Set()
  return async (url, headers = {}, stage = '视频') => {
    if (!validUrl(url)) throw Error('媒体地址无效')
    await wait()
    // 同一 CDN 的清单、密钥和分片可能采用不同的跨域规则。
    const route = stage + ':' + new URL(url).origin
    const probe = stage === '续传视频' || (headers.Range === 'bytes=0-0' && task.kind !== 'HLS')
    const fullFile = task.kind !== 'HLS' && !headers.Range
    // 探测也可能收到完整视频，此时 45 秒超时只限制等待响应头的时间。
    const timeout = fullFile || probe ? signal : AbortSignal.any([signal, AbortSignal.timeout(45000)])
    const fromPage = async () => {
      try {
        return await pageFetch(task, url, headers, timeout)
      } catch {
        signal.throwIfAborted()
        return null
      }
    }
    const preferPage = pageOrigins.has(route)
    let response = preferPage ? await fromPage() : null
    if (!response) {
      const controller = probe ? new AbortController() : null
      const timer = controller && setTimeout(() => controller.abort(), 45000)
      try {
        response = await fetch(url, {
          headers,
          credentials: 'include',
          cache: 'no-store',
          signal: controller ? AbortSignal.any([signal, controller.signal]) : timeout,
        })
      } finally {
        clearTimeout(timer)
      }
      if (probe && [401, 403, 416].includes(response.status)) return response
      if ([401, 403].includes(response.status)) {
        const status = response.status
        await response.body?.cancel()
        response = task.documentId && !preferPage ? await fromPage() : null
        if (!response) {
          throw Object.assign(
            Error(stage + '请求被拒绝 HTTP ' + status + '，请在原页登录并确认可播放后重试'),
            { status },
          )
        }
        pageOrigins.add(route)
      } else {
        pageOrigins.delete(route)
      }
    }
    if (
      !response.ok ||
      /^(text\/html|application\/json)/i.test(response.headers.get('content-type') || '')
    ) {
      await response.body?.cancel()
      const error = Error(stage + '请求失败 HTTP ' + response.status + '，请在原页重新获取资源')
      error.status = response.status
      const delay = response.headers.get('Retry-After')
      if (delay) {
        const ms = /^\d+$/.test(delay) ? Number(delay) * 1000 : Date.parse(delay) - Date.now()
        if (Number.isFinite(ms) && ms > 0) error.retryAfter = ms
      }
      throw error
    }
    return response
  }
}
