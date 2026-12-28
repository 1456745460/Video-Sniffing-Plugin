import { detect, merge, validUrl } from './media.js'
import { fileStem } from './naming.js'
import { command, configure, enqueue, init, nativeReady, update, downloadChange, suggestName } from './tasks.js'

const session = chrome.storage.session
const pages = new Map()
const key = (id) => 'page:' + id
const ready = init()
chrome.storage.local.onChanged.addListener((changes) => {
  if (changes.settings) ready.then(() => configure(changes.settings.newValue))
})

function clear(id) {
  pages.delete(id)
  session.remove(key(id))
  chrome.action.setBadgeText({ tabId: id, text: '' }).catch(() => {})
}

async function loadPage(id) {
  if (!pages.has(id)) {
    const page = { items: [] }
    page.loaded = session.get(key(id)).then((result) => {
      page.items = result[key(id)] || []
    })
    pages.set(id, page)
  }
  const page = pages.get(id)
  await page.loaded
  if (pages.get(id) === page) return page
}

async function record(id, candidates, source) {
  const page = await loadPage(id)
  if (!page) return
  const rows = page.items
  let items = rows
  for (const item of candidates) items = merge(items, item, source)
  page.items = items
  if (items === rows) return
  // 缩略图只保留最近几项，限制 storage.session 占用。
  for (let i = 6; i < items.length; i++) delete items[i].poster
  await session.set({ [key(id)]: items })
  if (items.length !== rows.length)
    chrome.action.setBadgeText({ tabId: id, text: String(items.length) }).catch(() => {})
}

chrome.action.setBadgeBackgroundColor({ color: '#067858' })
chrome.tabs.onRemoved.addListener(clear)
chrome.webNavigation.onBeforeNavigate.addListener(({ tabId, frameId }) => {
  if (frameId === 0) clear(tabId)
})
chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0 || details.statusCode < 200 || details.statusCode >= 300) return
    const headers = details.responseHeaders
    const header = (name) => headers.find((h) => h.name.toLowerCase() === name)?.value || ''
    const item = detect(
      details.url,
      header('content-type'),
      header('content-length'),
      header('content-range'),
    )
    if (item) record(details.tabId, [{ ...item, documentId: details.documentId }])
  },
  { urls: ['http://*/*', 'https://*/*'], types: ['media', 'xmlhttprequest', 'other'] },
  ['responseHeaders'],
)

chrome.downloads.onDeterminingFilename.addListener(suggestName)
chrome.downloads.onChanged.addListener((delta) => {
  if (delta.state || delta.paused) ready.then(() => downloadChange(delta.id))
})

// 离屏文档只能用 runtime API。只向捕获该资源的原始文档转发，导航后连接自动失效。
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'page-fetch' || port.sender.url !== chrome.runtime.getURL('offscreen.html'))
    return
  let page
  port.onDisconnect.addListener(() => page?.disconnect())
  port.onMessage.addListener((message) => {
    if (!page) {
      page = chrome.tabs.connect(message.tabId, { name: port.name, documentId: message.documentId })
      page.onMessage.addListener((data) => port.postMessage(data))
      page.onDisconnect.addListener(() => {
        void chrome.runtime.lastError
        port.disconnect()
      })
    }
    page.postMessage(message)
  })
})

async function pageInfo(tab) {
  const info = tab && await chrome.tabs.sendMessage(tab.id, { action: 'titles' }, { frameId: 0 }).catch(() => null)
  return { ...info, url: tab?.url || '', title: tab?.title || '' }
}

async function handle(message) {
  await ready
  const { action, tabId } = message
  if (action === 'titles') return pageInfo(await chrome.tabs.get(tabId))
  if (action === 'scan') {
    const tab = await chrome.tabs.get(tabId).catch(() => null)
    if (tab) chrome.tabs.sendMessage(tabId, { action: 'scan' }).catch(() => {})
    return { ...await pageInfo(tab), ready: await nativeReady() }
  }
  if (action === 'rename') {
    const page = await loadPage(tabId)
    const item = page?.items.find((row) => row.url === message.url)
    if (!item) throw Error('视频已更新，请重新选择')
    item.customName = fileStem(message.name)
    await session.set({ [key(tabId)]: page.items })
    return
  }
  if (action === 'add') {
    const tab = await chrome.tabs.get(tabId)
    if (!validUrl(tab.url)) throw Error('请打开视频网页')
    const items = (await session.get(key(tabId)))[key(tabId)] || []
    const selected = message.page
      ? [{ url: tab.url, kind: 'PAGE' }]
      : items.filter((row) => message.urls.includes(row.url))
    if (!selected.length) throw Error('视频已更新，请重新选择')
    return enqueue(selected, { ...tab, ...await pageInfo(tab) }, message.settings)
  }
  return command(action, message.id)
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message.target === 'offscreen') return
  if (sender.tab && !sender.url?.startsWith(chrome.runtime.getURL(''))) {
    if (message.action === 'navigate' && sender.frameId === 0) {
      clear(sender.tab.id)
      return
    }
    if (message.action === 'resources') {
      const items = message.resources.map(({ name, contentType }) => detect(name, contentType))
      record(
        sender.tab.id,
        items.filter(Boolean).map((item) => ({ ...item, documentId: sender.documentId })),
        'timing',
      )
      return
    }
    if (message.action !== 'video' || !validUrl(message.url)) return
    const { url, poster, height, duration, title } = message
    const item = detect(url) || detect(url, 'video/mp4')
    if (item) {
      const metadata = {
        ...item,
        documentId: sender.documentId,
        poster,
        height,
        duration,
        title: title.slice(0, 150),
      }
      record(sender.tab.id, [metadata], 'video')
    }
    return
  }
  if (!sender.url?.startsWith(chrome.runtime.getURL(''))) return
  if (message.action === 'update') {
    // 保存操作结束后需要回收离屏任务，先确认收到消息，避免双方互相等待。
    reply({})
    ready.then(() => update(message))
    return
  }
  handle(message).then(
    (result) => reply(result ?? {}),
    (error) => reply({ error: error.message }),
  )
  return true
})
