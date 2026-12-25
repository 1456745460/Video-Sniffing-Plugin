import { parseHls } from './stream.js'
import { checkpoint, discard } from './checkpoint.js'
import { direct } from './direct.js'
import { mediaRequest } from './request.js'
import { videoMime } from './media.js'
import { HlsPipeline } from './hls.js'

const jobs = new Map()

async function loadHls(task, request) {
  async function load(url, depth) {
    if (depth >= 4) throw Error('清单嵌套过深')
    const response = await request(url, {}, 'HLS 清单')
    const manifest = await response.blob()
    if (manifest.size > 16 * 1024 * 1024) throw Error('清单过大，请使用本地引擎')
    const list = parseHls(await manifest.text(), response.url, task.quality)
    if (list.parts) return { video: list }
    const tracks = await load(list.next, depth + 1)
    if (list.audio) tracks.audio = (await load(list.audio, depth + 1)).video
    return tracks
  }
  return load(task.url, 0)
}

async function writeHls(job, task, tracks, writer, request, wait, send, saved) {
  await wait()
  const pipeline = new HlsPipeline(tracks, task.threads, request, job.controller.signal, job.cache, saved)
  job.pipeline = pipeline
  let bytes = 0
  let progress = 0
  let elapsed = 0
  let last = performance.now()
  const samples = [{ time: last, received: 0, written: 0 }]
  const report = () => {
    const time = performance.now()
    if (job.paused) {
      last = time
      samples.splice(0, samples.length, { time, received: pipeline.bytes, written: bytes })
      return
    }
    elapsed += time - last
    last = time
    const first = samples[0]
    const seconds = Math.max(time - first.time, 1) / 1000
    samples.push({ time, received: pipeline.bytes, written: bytes })
    if (samples.length > 4) samples.shift()
    // 重新封装可能从头读取本地缓存，下载进度只按已提交的分片计算。
    const count = pipeline.count + pipeline.restored
    return send({
      bytes: pipeline.savedBytes,
      progress: progress === 1 ? 1 : Math.min(0.99, count / pipeline.total),
      speed: Math.round((pipeline.bytes - first.received) / seconds),
      hls: {
        active: pipeline.active,
        limit: pipeline.limit.current,
        count,
        total: pipeline.total,
        encrypted: pipeline.encrypted,
        latency: pipeline.count ? Math.round(pipeline.duration / pipeline.count) : 0,
        output: Math.round((bytes - first.written) / seconds),
        remaining: progress > 0 ? Math.ceil(((elapsed / 1000) * (1 - progress)) / progress) : 0,
      },
    })
  }
  const timer = setInterval(() => report()?.catch(() => {}), 500)
  try {
    if (tracks.audio || tracks.video.remux) {
      const { remux } = await import('./remux.js')
      await remux(tracks, pipeline, writer, wait, (position, ratio) => {
        bytes = position
        if (Number.isFinite(ratio)) progress = Math.min(1, Math.max(0, ratio))
      })
    } else {
      let completed = 0
      for (const file of tracks.video.files) {
        const blob = await pipeline.get(file)
        await wait()
        await writer.write(blob)
        bytes += blob.size
        if (!file.init) progress = ++completed / pipeline.total
      }
    }
    await wait()
    await report()
  } finally {
    clearInterval(timer)
    pipeline.close()
  }
}

async function transfer(job, task) {
  const { signal } = job.controller
  const send = (data) => chrome.runtime.sendMessage({ action: 'update', id: task.id, ...data })
  const wait = async () => {
    while (job.paused) await job.paused
    signal.throwIfAborted()
  }
  const request = mediaRequest(task, signal, wait)
  const cache = await checkpoint(task.id)
  job.cache = cache
  let ext = task.kind.toLowerCase()
  let files
  // 保存到 Chrome 下载目录失败时，已合并的成品可以直接再次交付。
  const ready = await cache.read('ready')
  if (ready) {
    const saved = JSON.parse(await ready.text())
    ext = saved.ext
    files = []
    for (const [name, size] of saved.files) {
      const file = await cache.read(name)
      if (file?.size !== size) {
        files = null
        break
      }
      files.push(file)
    }
  }
  if (!files && task.kind === 'HLS') {
    const tracks = await loadHls(task, request)
    ext = tracks.audio || tracks.video.remux ? 'mp4' : tracks.video.ext
    const saved = (await cache.select(tracks)) ? await cache.inventory() : null
    for (const [track, list] of Object.entries(tracks)) {
      list.files.forEach((file, index) => {
        file.name = track + '-' + index
      })
    }
    const file = await cache.open('output')
    const writer = await file.createWritable()
    try {
      await writeHls(job, task, tracks, writer, request, wait, send, saved)
      await writer.close()
    } catch (error) {
      await writer.abort().catch(() => {})
      throw error
    }
    files = [await file.getFile()]
  } else if (!files) {
    files = await direct(job, task, request, wait, send)
  }
  await wait()
  const output = new Blob(files, { type: videoMime(ext) })
  if (!output.size) throw Error('视频为空')
  // 部分站点将视频标为 text/plain，也可能用 HTTP 200 返回纯文本错误。
  const prefix = await output.slice(0, 512).text()
  if (!/[\x00-\x08\x0b\x0e-\x1a\x1c-\x1f]/.test(prefix)) {
    await discard(task.id)
    job.bytes = 0
    throw Error('服务器返回了文本，请在原页重新获取视频')
  }
  const saved = { ext, files: files.map((file) => [file.name, file.size]) }
  await cache.write('ready', JSON.stringify(saved))
  await wait()
  job.blob = URL.createObjectURL(output)
  await send({ save: job.blob, ext })
}

async function cleanup(id, keep) {
  const job = jobs.get(id)
  if (job) {
    job.controller.abort()
    job.paused = false
    job.release?.()
    await job.finished.catch(() => {})
    await Promise.allSettled(job.pipeline?.pending ?? job.pending)
    if (job.blob) URL.revokeObjectURL(job.blob)
    jobs.delete(id)
  }
  if (!keep) await discard(id)
}

async function pause(job) {
  if (!job.paused) {
    job.pipeline?.pause()
    const { promise, resolve } = Promise.withResolvers()
    job.paused = promise
    job.release = resolve
  }
  await Promise.all([...job.flushers].map((commit) => commit()))
  if (job.pipeline) {
    const { savedBytes, count, restored, total } = job.pipeline
    return { bytes: savedBytes, progress: Math.min(0.99, (count + restored) / total) }
  }
  return { bytes: job.bytes, total: job.total, progress: job.total ? job.bytes / job.total : 0 }
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message.target !== 'offscreen') return
  const { action, id, task } = message
  const current = jobs.get(id)
  if (action === 'start' && !current) {
    const job = { controller: new AbortController(), pending: new Set(), flushers: new Set() }
    jobs.set(id, job)
    job.finished = transfer(job, task)
    job.finished.catch((error) => {
      if (!job.controller.signal.aborted) {
        const bytes = job.bytes ?? job.pipeline?.savedBytes
        chrome.runtime.sendMessage({ action: 'update', id, bytes, error: error.message })
      }
    })
  } else if (action === 'cleanup') {
    cleanup(id, task.state === 'error').then(() => reply(true), () => reply(false))
    return true
  } else if (current && action === 'pause') {
    pause(current).then(reply, (error) => reply({ error: error.message }))
    return true
  } else if (current && action === 'resume') {
    current.paused = null
    current.release?.()
    current.pipeline?.resume()
  }
  reply([...jobs.keys()])
})
