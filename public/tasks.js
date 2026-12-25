import { engineFor, filename } from './media.js'
import { discard } from './checkpoint.js'

const session = chrome.storage.session
let tasks = []
let port, handshake, creating, idleTimer
const send = (action, task) =>
  chrome.runtime.sendMessage({ target: 'offscreen', action, id: task.id, task })
const active = (t) => ['running', 'saving', 'stopping', 'cancelling'].includes(t.state)
const finished = (t) => ['done', 'cancelled', 'error'].includes(t.state)
const cleaning = new Map()
function save() {
  const recoverable = tasks.filter((task) => !['done', 'cancelled'].includes(task.state))
  return Promise.all([session.set({ tasks }), chrome.storage.local.set({ recoverable })])
}
const hasDocument = async () =>
  (await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length > 0

export async function init() {
  await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })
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
        resolve(true)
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
}

export async function enqueue(items, tab, settings) {
  const ready = settings.engine !== 'browser' && (await nativeReady())
  const added = []
  for (const item of items) {
    const engine = engineFor(item.kind, ready, settings.engine)
    if (engine === 'blocked' || tasks.some((t) => t.url === item.url && !finished(t))) continue
    const referer = new URL(tab.url).origin + '/'
    const previous = tasks.find((t) =>
      t.state === 'error' && t.url === item.url && t.kind === item.kind &&
      t.engine === engine && t.quality === settings.quality,
    )
    if (previous) tasks.splice(tasks.indexOf(previous), 1)
    const task = {
      id: previous?.id ?? crypto.randomUUID(),
      url: item.url,
      kind: item.kind,
      tabId: tab.id,
      documentId: item.documentId,
      engine,
      referer,
      title: (item.title || tab.title || 'video').slice(0, 150),
      threads: settings.threads,
      quality: settings.quality,
      state: 'queued',
      created: Date.now(),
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

async function start(task, resume = false) {
  if (cleaning.has(task.id)) await cleaning.get(task.id)
  if (task.engine === 'native') {
    if (!(await nativeReady())) throw Error('无法连接本地引擎')
    if (task.state === 'running') {
      task.started = true
      port.postMessage({ ...task, action: 'start', resume })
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
  for (const task of tasks.toReversed()) {
    if (tasks.filter(active).length >= 2) break
    if (task.state !== 'queued') continue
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
    task.filename = filename(task.title, data.ext)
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
  if (data.hls) {
    if (task.state !== 'running') return
    task.hls = data.hls
  }
  for (const key of ['bytes', 'total', 'speed', 'progress']) {
    if (Number.isFinite(data[key])) task[key] = data[key]
  }
  await save()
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

export async function command(action, id) {
  if (action === 'clear') {
    const failed = tasks.filter((task) => task.state === 'error')
    tasks = tasks.filter((task) => !finished(task))
    await Promise.all(failed.filter((t) => t.engine === 'browser').map(async (task) => {
      await cleaning.get(task.id)
      await discard(task.id)
    }))
    const native = failed.filter((t) => t.engine === 'native')
    if (native.length && await nativeReady()) {
      for (const task of native) port.postMessage({ action: 'cancel', id: task.id })
    }
    return save()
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
  if (!task || task.state === 'cancelling') return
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
    if (state === 'error') {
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
    if (task.engine === 'native' && port) {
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
  return schedule()
}
