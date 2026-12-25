import { parseHls, ordered, checkRange, splitRanges } from './stream.js'
import { mediaRequest } from './request.js'
import { videoMime } from './media.js'
import { HlsPipeline } from './hls.js'

const jobs = new Map()
const directory = (async () => {
  const root = await navigator.storage.getDirectory()
  const dir = await root.getDirectoryHandle('streamcatch', { create: true })
  // 同一扩展只有一个离屏文档。新建时清除上次浏览器退出遗留的暂存文件。
  for await (const key of dir.keys()) await dir.removeEntry(key).catch(() => {})
  return dir
})()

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

async function writeHls(job, task, tracks, writer, request, wait, send) {
  await wait()
  const pipeline = new HlsPipeline(tracks, task.threads, request, job.controller.signal)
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
    return send({
      bytes,
      progress,
      speed: Math.round((pipeline.bytes - first.received) / seconds),
      hls: {
        active: pipeline.active,
        limit: pipeline.limit.current,
        count: pipeline.count,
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
    delete job.pipeline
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
  const retry = async (read) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await read()
      } catch (error) {
        if (attempt >= 2 || signal.aborted || /HTTP 40[13]/.test(error.message)) throw error
        await new Promise((resolve) => setTimeout(resolve, 400 * 2 ** attempt))
      }
    }
  }
  let total = 0
  let lastBytes = 0
  let last = performance.now()
  const progress = async (bytes, ratio) => {
    const now = performance.now()
    if (now - last < 350 && ratio !== 1) return
    const speed = Math.round((1000 * (bytes - lastBytes)) / Math.max(1, now - last))
    await send({ bytes, total, speed, progress: ratio })
    last = now
    lastBytes = bytes
  }
  let ext = task.kind.toLowerCase()
  let parts, read, tracks, fullDownload
  if (task.kind === 'HLS') {
    tracks = await loadHls(task, request)
    ext = tracks.audio || tracks.video.remux ? 'mp4' : tracks.video.ext
  } else {
    const probe = await request(task.url, { Range: 'bytes=0-0' })
    const match = probe.headers.get('Content-Range')?.match(/^bytes 0-0\/(\d+)$/)
    total = Number(match?.[1]) || 0
    const etag = probe.headers.get('ETag')
    if (probe.status !== 200) await probe.body?.cancel()
    if (probe.status !== 206 || total < 2 * 1024 * 1024) {
      // 忽略 Range 的服务器已经返回了整个文件。所有直链都在保存前检查实际内容。
      fullDownload = probe.status === 200 ? probe : await request(task.url, {}, '完整视频')
      if (fullDownload.status !== 200) {
        await fullDownload.body?.cancel()
        throw Error('视频响应不完整')
      }
      total = Number(fullDownload.headers.get('Content-Length')) || 0
    } else {
      if (!Number.isSafeInteger(total) || total > 1024 ** 4) throw Error('文件过大，请使用本地引擎')
      parts = splitRanges(total, 2 * 1024 * 1024)
      read = async ([start, end]) => {
        const headers = { Range: 'bytes=' + start + '-' + end }
        if (etag && !etag.startsWith('W/')) headers['If-Range'] = etag
        const response = await request(task.url, headers)
        if (response.status !== 206) {
          await response.body?.cancel()
          throw Error('视频源已变化，请刷新原页面重试')
        }
        const data = await response.blob()
        checkRange(response.headers.get('Content-Range'), start, end, total, data.size)
        return data
      }
    }
  }
  const file = await (await directory).getFileHandle(task.id, { create: true })
  const writer = await file.createWritable()
  try {
    let bytes = 0
    if (tracks) {
      await writeHls(job, task, tracks, writer, request, wait, send)
    } else if (fullDownload) {
      await fullDownload.body.pipeTo(
        new WritableStream({
          async write(chunk) {
            await wait()
            await writer.write(chunk)
            bytes += chunk.byteLength
            await progress(bytes, total ? bytes / total : 0)
          },
        }),
        { signal },
      )
    } else if (parts) {
      let completed = 0
      await ordered(
        parts,
        Math.min(task.threads, 32),
        (part) => retry(() => read(part)),
        async (data) => {
          await wait()
          await writer.write(data)
          bytes += data.size
          await progress(bytes, ++completed / parts.length)
        },
      )
    }
    await writer.close()
    await wait()
    const output = await file.getFile()
    if (!output.size) throw Error('视频为空')
    // 部分站点将视频标为 text/plain，也可能用 HTTP 200 返回纯文本错误。
    const prefix = await output.slice(0, 512).text()
    if (!/[\x00-\x08\x0b\x0e-\x1a\x1c-\x1f]/.test(prefix)) {
      throw Error('服务器返回了文本，请在原页重新获取视频')
    }
    // 暂存文件以任务 ID 命名，缺少 MIME 时 Chrome 会将 Blob 按文本保存。
    job.blob = URL.createObjectURL(output.slice(0, output.size, videoMime(ext)))
    await send({ save: job.blob, ext })
  } catch (error) {
    await writer.abort().catch(() => {})
    throw error
  }
}

async function cleanup(id) {
  const job = jobs.get(id)
  if (!job) return
  jobs.delete(id)
  job.controller.abort()
  job.paused = false
  job.release?.()
  await job.finished.catch(() => {})
  if (job.blob) URL.revokeObjectURL(job.blob)
  await (await directory).removeEntry(id).catch(() => {})
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message.target !== 'offscreen') return
  const { action, id, task } = message
  const current = jobs.get(id)
  if (action === 'start' && !current) {
    const job = { controller: new AbortController() }
    jobs.set(id, job)
    job.finished = transfer(job, task)
    job.finished.catch((error) => {
      if (!job.controller.signal.aborted) {
        chrome.runtime.sendMessage({ action: 'update', id, error: error.message })
      }
    })
  } else if (action === 'cleanup') {
    cleanup(id).then(() => reply(true))
    return true
  } else if (current && action === 'pause' && !current.paused) {
    current.pipeline?.pause()
    current.paused = new Promise((resolve) => {
      current.release = resolve
    })
  } else if (current && action === 'resume') {
    current.paused = null
    current.release?.()
    current.pipeline?.resume()
  }
  reply([...jobs.keys()])
})
