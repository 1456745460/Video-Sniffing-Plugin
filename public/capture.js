function videoTitle(video) {
  const label = video.getAttribute('aria-labelledby')?.split(/\s+/)
    .map((id) => document.getElementById(id)?.textContent).join(' ').trim()
  const caption = video.closest('figure')?.querySelector('figcaption')?.textContent
  return (video.title || label || video.getAttribute('aria-label') || caption || '').trim().slice(0, 200)
}

// 仅在视频就绪或开始播放时读取元数据，避免轮询页面。
function capture(video) {
  if (!(video instanceof HTMLVideoElement) || video.error) return
  const url = video.currentSrc || video.src
  if (!/^https?:/i.test(url)) return
  let poster = ''
  if (video.videoWidth && video.readyState >= 2) {
    try {
      const canvas = document.createElement('canvas')
      canvas.width = 192
      canvas.height = 108
      canvas.getContext('2d').drawImage(video, 0, 0, 192, 108)
      poster = canvas.toDataURL('image/jpeg', 0.72)
    } catch {
      /* 跨源视频使用格式图标 */
    }
  }
  chrome.runtime
    .sendMessage({
      action: 'video',
      url,
      poster,
      height: video.videoHeight,
      duration: Math.floor(video.duration) || 0,
      title: videoTitle(video),
    })
    .catch(() => {})
}
for (const name of ['loadeddata', 'playing']) {
  document.addEventListener(name, (event) => capture(event.target), true)
}
let since = 0
if (window === window.top) {
  navigation.addEventListener('currententrychange', (event) => {
    if (event.from.url === location.href) return
    since = performance.now()
    chrome.runtime.sendMessage({ action: 'navigate' }).catch(() => {})
  })
}
// HLS 播放器的 currentSrc 经常是 blob:，清单只能从网络请求获取，单独读取顶层页面信息。
function pageTitles() {
  const videos = []
  function visit(node, depth = 0) {
    if (!node || typeof node !== 'object' || depth > 10 || videos.length >= 60) return
    const type = node['@type']
    const isVideo = type === 'VideoObject' || (Array.isArray(type) && type.includes('VideoObject'))
    if (isVideo && typeof node.name === 'string') {
      const src = node.contentUrl || node.embedUrl
      const url = typeof src === 'string' && src.length <= 8192 && URL.canParse(src, document.baseURI)
        ? new URL(src, document.baseURI).href : ''
      videos.push({ name: node.name.slice(0, 200), url })
    }
    for (const child of Object.values(node)) visit(child, depth + 1)
  }
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    const json = script.textContent
    if (json.length > 512000 || !json.includes('VideoObject')) continue
    try {
      visit(JSON.parse(json))
    } catch {
      // 忽略格式不完整的结构化数据，继续读取其他标题。
    }
  }
  const players = document.querySelectorAll('video')
  const player = players.length === 1 && players[0]
  return {
    videos,
    playerTitle: player && player.currentSrc.startsWith('blob:') ? videoTitle(player) : '',
    ogTitle: document.querySelector('meta[property="og:title"]')?.content.slice(0, 200),
    siteName: document.querySelector('meta[property="og:site_name"]')?.content.trim().slice(0, 100),
    heading: document.querySelector('h1')?.textContent.trim().slice(0, 200),
  }
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message.action === 'titles') {
    reply(pageTitles())
    return
  }
  if (message.action !== 'scan') return
  document.querySelectorAll('video').forEach(capture)
  // 扩展冷启动时网络监听器可能晚于页面请求就绪，利用资源时序补回候选。
  const resources = new Map()
  for (const entry of performance.getEntriesByType('resource')) {
    const { name, startTime, initiatorType, responseStatus, contentType } = entry
    if (startTime < since || !['fetch', 'xmlhttprequest', 'video'].includes(initiatorType)) continue
    // 跨域资源可能隐藏状态码和 MIME，保留按后缀补扫的能力。
    if (responseStatus && (responseStatus < 200 || responseStatus >= 300)) continue
    const mediaPath = /\.(mp4|webm|mov|flv|mkv|m3u8|mpd)(?:[?#]|$)/i.test(name)
    if (!mediaPath && !/^(video\/|[^/]+\/.*(?:mpegurl|dash\+xml))/i.test(contentType)) continue
    resources.set(name, { name, contentType })
  }
  if (resources.size)
    chrome.runtime
      .sendMessage({ action: 'resources', resources: [...resources.values()].slice(-60) })
      .catch(() => {})
})

// 仅当扩展请求被拒绝时，在播放文档中按浏览器正常的来源、Cookie 和 CORS 规则读取。
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'page-fetch') return
  const controller = new AbortController()
  port.onDisconnect.addListener(() => controller.abort())
  let reader
  port.onMessage.addListener(async ({ url, headers }) => {
    try {
      if (url) {
        const options = {
          headers,
          cache: 'no-store',
          signal: controller.signal,
        }
        // 由浏览器按 Cookie 和 CORS 规则附带凭据。仅支持通配来源的 CDN 仍可匿名读取。
        let response
        try {
          response = await fetch(url, { ...options, credentials: 'include' })
        } catch (error) {
          if (controller.signal.aborted || new URL(url).origin === location.origin) throw error
          response = await fetch(url, { ...options, credentials: 'same-origin' })
        }
        reader = response.body?.getReader()
        const fields = ['content-length', 'content-range', 'content-type', 'content-encoding',
          'etag', 'last-modified', 'retry-after']
        const values = fields.filter((key) => response.headers.has(key))
        port.postMessage({
          status: response.status,
          url: response.url,
          headers: values.map((key) => [key, response.headers.get(key)]),
        })
        return
      }
      // 由写盘端按需拉取。Chrome 124 消息通道使用 JSON，二进制块需编码。
      const chunk = await reader?.read()
      if (!chunk || chunk.done) return port.postMessage({ done: true })
      const data = chunk.value
      if (data.toBase64) return port.postMessage({ data: data.toBase64() })
      let binary = ''
      for (let offset = 0; offset < data.length; offset += 16384) {
        binary += String.fromCharCode(...data.subarray(offset, offset + 16384))
      }
      port.postMessage({ data: btoa(binary) })
    } catch {
      if (!controller.signal.aborted) port.disconnect()
    }
  })
})
