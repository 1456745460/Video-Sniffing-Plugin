import { engineFor } from './media.js'
import { downloadName, filename, fileStem } from './naming.js'
import { discard } from './checkpoint.js'

const session = chrome.storage.session
let tasks = []
let port, handshake, creating, idleTimer
const send = (action, task) =>
  chrome.runtime.sendMessage({ target: 'offscreen', action, id: task.id, task })
const active = (t) => ['running', 'saving', 'stopping', 'cancelling'].includes(t.state)
const finished = (t) => ['done', 'cancelled', 'error'].includes(t.state)
const cleaning = new Map()
let maxTasks = 2
let nativeLimit = 2
let supportsCookies = false
let sessionTimer, localTimer
let writing = Promise.resolve()

function persist(writeSession, writeLocal) {
  // 串行提交最新快照，避免旧进度在暂停、取消、清空之后覆盖新状态。
  const work = writing.then(async () => {
    const writes = []
    if (writeSession) writes.push(session.set({ tasks }))
    if (writeLocal) {
      const recoverable = tasks.filter((task) => !['done', 'cancelled'].includes(task.state))
      writes.push(chrome.storage.local.set({ recoverable }))
    }
    await Promise.all(writes)
  })
  writing = work.catch((error) => console.error('任务状态保存失败', error))
  return work
}

function save() {
  clearTimeout(sessionTimer)
  clearTimeout(localTimer)
  sessionTimer = localTimer = null
  return persist(true, true)
}

function saveProgress() {
  sessionTimer ??= setTimeout(() => {
    sessionTimer = null
    persist(true, false)
  }, 200)
  localTimer ??= setTimeout(() => {
    localTimer = null
    persist(false, true)
  }, 3000)
}

function taskLimit(value) {
  return [1, 2, 3, 4, 6].includes(value) ? value : 2
}

export function configure(settings) {
  const limit = taskLimit(settings?.maxTasks)
  if (limit === maxTasks) return
  maxTasks = limit
  return schedule()
}

const hasDocument = async () =>
  (await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length > 0

export async function init() {
  await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })
  maxTasks = taskLimit((await chrome.storage.local.get('settings')).settings?.maxTasks)
  const current = (await session.get('tasks')).tasks
  tasks = current ?? (await chrome.storage.local.get('recoverable')).recoverable ?? []
  const alive = (await hasDocument()) ? await send('list', {}).catch(() => []) : []
  for (const task of tasks) {
    if (finished(task)) continue
    if (task.downloadId != null) await downloadChange(task.downloadId)
    else if (!alive.includes(task.id) && (!current || task.state !== 'queued')) {
      Object.assign(task, { state: 'paused', speed: 0 })
      delete task.hls
      delete task.suspended
    }
  }
  await schedule()
  if (tasks.some((task) => task.clearing)) await clearFailed(true)
}

function sendCleanup(task) {
  port.postMessage({ action: 'cancel', id: task.id })
}

export function nativeReady() {
  clearTimeout(idleTimer)
  idleTimer = setTimeout(releaseIdlePort, 60000)
  if (handshake) return handshake
  const connection = chrome.runtime.connectNative('com.streamcatch.engine')
  port = connection
  handshake = new Promise((resolve) => {
    const timeout = setTimeout(() => {
      connection.disconnect()
      disconnected()
    }, 4000)
    function disconnected() {
      void chrome.runtime.lastError
      clearTimeout(timeout)
      resolve(false)
      if (port !== connection) return
      handshake = port = null
      nativeLimit = 2
      for (const task of tasks) {
        if (task.engine === 'native' && active(task))
          Object.assign(task, { state: 'error', error: '本地引擎已断开，请重试' })
      }
      schedule()
    }
    connection.onDisconnect.addListener(disconnected)
    connection.onMessage.addListener((data) => {
      if (data.state === 'ready') {
        clearTimeout(timeout)
        nativeLimit = taskLimit(data.maxTasks)
        supportsCookies = data.sessionCookies === true
        for (const task of tasks) {
          if (task.engine === 'native' && task.clearing) sendCleanup(task)
        }
        resolve(true)
        if (tasks.some((task) => task.engine === 'native' && task.state === 'queued')) schedule()
      } else update(data)
    })
    connection.postMessage({ action: 'ping' })
  })
  return handshake
}

function releaseIdlePort() {
  if (tasks.some((task) => task.engine === 'native' && !finished(task))) {
    idleTimer = setTimeout(releaseIdlePort, 60000)
    return
  }
  port?.disconnect()
  port = handshake = null
  nativeLimit = 2
}

export async function enqueue(items, tab, settings) {
  const ready = settings.engine !== 'browser' && (await nativeReady())
  const added = []
  const now = new Date()
  const template = settings.customNaming ? settings.nameTemplate : '{title}'
  for (const item of items) {
    const engine = engineFor(item.kind, ready, settings.engine)
    if (engine === 'blocked' || tasks.some((t) => t.url === item.url && !finished(t))) continue
    const referer = new URL(tab.url).origin + '/'
    const previous = tasks.find((t) =>
      t.state === 'error' && !t.clearing && t.url === item.url && t.kind === item.kind &&
      t.engine === engine && t.quality === settings.quality,
    )
    if (previous) tasks.splice(tasks.indexOf(previous), 1)
    const task = {
      id: previous?.id ?? crypto.randomUUID(),
      url: item.url,
      kind: item.kind,
      tabId: tab.id,
      incognito: !!tab.incognito,
      documentId: item.documentId,
      engine,
      referer,
      ...downloadName(item, tab, template, added.length + 1, now),
      threads: settings.threads,
      quality: settings.quality,
      state: 'queued',
      created: now.getTime(),
      bytes: previous?.bytes ?? 0,
      started: !!previous,
      total: previous?.total || item.size || 0,
      speed: 0,
    }
    tasks.unshift(task)
    added.push(task.id)
  }
  if (!added.length) throw Error('任务已存在或需要本地引擎')
  let count = 0
  tasks = tasks.filter((task) => !finished(task) || task.state === 'error' || ++count <= 50)
  await schedule()
  return { added }
}

// 只为即将发给本机的消息临时读取所选地址的 Cookie。任务快照不包含凭据。
async function sessionCookies(task) {
  if (!chrome.cookies || !(await chrome.permissions.contains({ permissions: ['cookies'] }))) return []
  if (!supportsCookies) throw Error('请更新本地增强引擎并重新连接，以使用浏览器登录状态')
  // 普通任务使用当前配置的默认存储区，无痕任务始终绑定原无痕标签页。
  let store
  if (task.incognito !== false) {
    const tab = await chrome.tabs.get(task.tabId).catch(() => null)
    if (task.incognito && !tab?.incognito) return []
    if (tab?.incognito) {
      const stores = await chrome.cookies.getAllCookieStores()
      store = stores.find((entry) => entry.tabIds.includes(tab.id))
      if (!store) return []
    }
  }
  const cookies = await chrome.cookies.getAll({ url: task.url, storeId: store?.id })
  return cookies.filter((cookie) => !cookie.partitionKey).map((cookie) => ({
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    hostOnly: cookie.hostOnly,
    path: cookie.path,
    secure: cookie.secure,
    expirationDate: cookie.expirationDate,
  }))
}

async function start(task, resume = false) {
  if (cleaning.has(task.id)) await cleaning.get(task.id)
  if (task.engine === 'native') {
    if (!(await nativeReady())) throw Error('无法连接本地引擎')
    if (task.state !== 'running') return
    const cookies = await sessionCookies(task)
    if (task.state === 'running') {
      const message = { ...task, action: 'start', resume, cookies }
      if (new TextEncoder().encode(JSON.stringify(message)).length > 1024 ** 2) {
        throw Error('站点会话过大，请清理该站点数据并重新登录')
      }
      task.started = true
      port.postMessage(message)
    }
  } else {
    if (creating || !(await hasDocument())) {
      creating ??= chrome.offscreen
        .createDocument({
          url: 'offscreen.html',
          reasons: ['BLOBS'],
          justification: '分片写入本地临时文件并交给 Chrome 保存',
        })
        .finally(() => {
          creating = null
        })
      await creating
    }
    if (task.state === 'running') await send('start', task)
  }
}

function schedule() {
  const running = tasks.filter(active)
  let slots = maxTasks - running.length
  let localSlots = nativeLimit - running.filter((task) => task.engine === 'native').length
  for (const task of tasks.toReversed()) {
    if (slots <= 0) break
    if (task.state !== 'queued') continue
    if (task.engine === 'native') {
      if (localSlots <= 0) continue
      localSlots--
    }
    slots--
    task.state = 'running'
    const pending = task.suspended
    delete task.suspended
    const work = pending ? resume(task) : start(task)
    work.catch((error) => update({ id: task.id, error: error.message }))
  }
  return save()
}

async function resume(task) {
  if (task.downloadId != null) return chrome.downloads.resume(task.downloadId)
  if (task.engine === 'native') return start(task, true)
  const jobs = await send('resume', task).catch(() => [])
  if (!jobs.includes(task.id)) await start(task)
}

async function finish(task, state, error) {
  if (finished(task)) return
  Object.assign(task, { state, error, speed: 0 })
  delete task.hls
  delete task.saveUrl
  if (task.engine === 'browser') {
    const cleanup = send('cleanup', task).catch(() => false)
    cleaning.set(task.id, cleanup)
    const removed = await cleanup
    if (!removed && state !== 'error') await discard(task.id).catch(() => {})
    cleaning.delete(task.id)
  }
  return schedule()
}

export async function update(data) {
  const task = tasks.find((t) => t.id === data.id)
  if (task?.clearing) {
    if (data.state === 'cancelled' || data.state === 'done') {
      tasks = tasks.filter((entry) => entry !== task)
    } else if (data.state === 'error') {
      delete task.clearing
      task.error = data.error || '断点清理失败，请重试'
    } else return
    return save()
  }
  if (!task || finished(task)) return
  // 本地引擎没有网页会话，遇到加密 HLS 也会在解析清单时结束任务。
  if (
    task.engine === 'native' &&
    task.kind === 'HLS' &&
    task.state === 'running' &&
    data.state === 'error' &&
    !data.partial &&
    /不支持加密 HLS|\b403\b/.test(data.error)
  ) {
    Object.assign(task, { engine: 'browser', state: 'queued', bytes: 0, total: 0, speed: 0 })
    return schedule()
  }
  if (data.error || data.state === 'error') {
    if (Number.isFinite(data.bytes)) task.bytes = data.bytes
    return finish(task, 'error', data.error || '下载失败')
  }
  if (data.state === 'done' || data.state === 'cancelled') {
    task.filename = data.filename
    return finish(task, data.state)
  }
  if (task.state === 'cancelling') return
  if (data.state === 'paused') {
    task.state = 'paused'
    task.speed = 0
    return schedule()
  }
  if (data.save) {
    delete task.hls
    task.speed = 0
    task.direct = !!data.direct
    task.state = task.direct ? 'running' : 'saving'
    if (task.qualityParts && data.height) {
      task.title = fileStem(task.qualityParts.join(data.height + 'P')) || task.title
    }
    task.filename = filename(task.title, data.ext)
    task.saveUrl = data.save
    await save()
    try {
      const id = await chrome.downloads.download({
        url: data.save,
        filename: 'StreamCatch/' + task.filename,
        conflictAction: 'uniquify',
        saveAs: false,
      })
      if (task.state === 'cancelled') return chrome.downloads.cancel(id)
      task.downloadId = id
      if (task.state === 'paused') await chrome.downloads.pause(id)
      await downloadChange(id)
    } catch (error) {
      await finish(task, 'error', error.message)
    }
    return
  }
  if (task.state !== 'running') return
  if (data.hls) {
    task.hls = data.hls
  }
  for (const key of ['bytes', 'total', 'speed', 'progress']) {
    if (Number.isFinite(data[key])) task[key] = data[key]
  }
  saveProgress()
}

// Chrome 确定最终路径时再次提供名称。按本次交付的 Blob 精确匹配，避免并行保存时串名。
export function suggestName(file, suggest) {
  const task = tasks.find((entry) => entry.saveUrl === file.url && entry.state === 'saving')
  if (!task || !file.url.startsWith('blob:' + chrome.runtime.getURL(''))) return suggest()
  suggest({ filename: 'StreamCatch/' + task.filename, conflictAction: 'uniquify' })
}

export async function downloadChange(id) {
  const task = tasks.find((t) => t.downloadId === id && !finished(t))
  if (!task) return
  const [file] = await chrome.downloads.search({ id })
  if (finished(task) || task.downloadId !== id) return
  if (!file || file.state === 'interrupted')
    return finish(task, 'error', file?.error || '下载记录丢失')
  if (task.direct) {
    const elapsed = Date.now() - (task.last || task.created)
    task.speed = Math.max(0, ((file.bytesReceived - task.bytes) * 1000) / Math.max(elapsed, 1))
    task.bytes = file.bytesReceived
    task.total = file.totalBytes
    task.last = Date.now()
  }
  if (file.state === 'complete') {
    task.filename = file.filename
    task.total = task.bytes = file.fileSize
    return finish(task, 'done')
  }
  if (file.paused && task.state !== 'queued') task.state = 'paused'
  else if (task.direct) task.state = 'running'
  return save()
}

async function clearFailed(pendingOnly = false) {
  const failed = tasks.filter((task) => task.state === 'error' && (!pendingOnly || task.clearing))
  // 先保存清理意图。重启或本地端口断开后，凭原编号继续清理，收到回执才移除记录。
  for (const task of failed) task.clearing = true
  await save()
  const native = failed.filter((task) => task.engine === 'native')
  if (native.length) {
    const connected = !!handshake
    if (await nativeReady() && connected) {
      for (const task of native) sendCleanup(task)
    }
  }
  for (const task of failed) {
    if (task.engine !== 'browser') continue
    try {
      await cleaning.get(task.id)
      await discard(task.id)
      tasks = tasks.filter((entry) => entry !== task)
    } catch (error) {
      delete task.clearing
      task.error = '断点清理失败：' + error.message
    }
  }
  await save()
  return { pending: failed.filter((task) => task.clearing && tasks.includes(task)).length }
}

async function batch(action) {
  const targets = tasks.toReversed().filter((task) => {
    if (task.clearing) return false
    if (action === 'pauseAll') return ['running', 'queued'].includes(task.state)
    return task.state === (action === 'resumeAll' ? 'paused' : 'error')
  })
  const operation = action === 'pauseAll' ? 'pause' : 'resume'
  const results = await Promise.allSettled(targets.map((task) => command(operation, task.id, true)))
  await schedule()
  return { skipped: results.filter((item) => item.status === 'rejected').length }
}

export async function command(action, id, grouped = false) {
  if (['pauseAll', 'resumeAll', 'retryAll'].includes(action)) return batch(action)
  if (action === 'clear' || action === 'clearFailed') {
    if (action === 'clear') tasks = tasks.filter((task) => !finished(task) || task.state === 'error')
    return clearFailed()
  }
  if (action === 'poll') {
    await Promise.all(
      tasks
        .filter((t) => active(t) && t.direct && t.downloadId != null)
        .map((t) => downloadChange(t.downloadId)),
    )
    return
  }
  const task = tasks.find((t) => t.id === id)
  if (!task || task.clearing || task.state === 'cancelling') return
  if (action === 'show') {
    if (task.downloadId != null) chrome.downloads.show(task.downloadId)
    else if (await nativeReady()) port.postMessage({ action, id })
    else throw Error('本地引擎未连接')
  } else if (action === 'resume' && ['paused', 'error'].includes(task.state)) {
    const state = task.state
    if (task.engine === 'browser' && task.tabId != null) {
      // 刷新会更换 documentId。仅复用原标签页中重新捕获的完全相同地址。
      const key = 'page:' + task.tabId
      const items = (await session.get(key))[key] || []
      if (task.state !== state || !tasks.includes(task)) return
      const item = items.find((row) => row.url === task.url && row.kind === task.kind)
      if (item?.documentId) task.documentId = item.documentId
    }
    if (task.clearing) return
    if (state === 'error') {
      if (tasks.some((other) => other.url === task.url && !finished(other))) {
        throw Error('同一地址已有下载任务')
      }
      delete task.downloadId
      delete task.direct
      delete task.hls
      delete task.error
    } else task.suspended = true
    task.state = 'queued'
  } else if (action === 'cancel' && !finished(task)) {
    if (task.engine === 'native' && (task.started || task.suspended || task.bytes)) {
      // 已发布的文件会收到 done。暂停后重新排队的任务也需由主机清理临时文件。
      task.state = 'cancelling'
      if (!(await nativeReady())) return finish(task, 'error', '无法连接本地引擎')
      if (task.state === 'cancelling') port.postMessage({ action, id })
      return save()
    }
    if (task.downloadId != null) chrome.downloads.cancel(task.downloadId).catch(() => {})
    return finish(task, 'cancelled')
  } else if (action === 'pause' && task.state === 'queued') {
    task.state = 'paused'
  } else if (action === 'pause' && task.state === 'running') {
    task.state = 'stopping'
    if (task.engine === 'native' && port && task.started) {
      port.postMessage({ action, id })
    } else {
      let snapshot
      if (task.downloadId != null) {
        try {
          await chrome.downloads.pause(task.downloadId)
        } catch (error) {
          if (task.state === 'stopping') task.state = 'running'
          throw error
        }
      } else if (task.engine === 'browser') {
        snapshot = await send('pause', task).catch(() => null)
      }
      if (task.state !== 'stopping') return
      if (snapshot?.error) return finish(task, 'error', snapshot.error)
      if (Number.isFinite(snapshot?.bytes)) {
        task.bytes = snapshot.bytes
        task.progress = snapshot.progress
        if (snapshot.total != null) task.total = snapshot.total
      }
      task.state = 'paused'
      task.speed = 0
      delete task.hls
    }
  }
  if (!grouped) return schedule()
}
