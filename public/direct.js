import { checkRange, ordered, splitRanges } from './stream.js'

const chunkSize = 2 * 1024 * 1024

function validator(response) {
  const etag = response.headers.get('ETag')
  return etag && !etag.startsWith('W/') ? etag : response.headers.get('Last-Modified')
}

// 断网时提交已成功写入的前缀。范围或长度不符时整次写入作废。
async function receive(job, response, handle, offset, expected, wait, progress) {
  let writer
  let size = offset
  let pending = Promise.resolve()
  // OPFS 的 write 只写暂存副本。暂停必须排在当前写入之后，等 close 完成才算落盘。
  function commit() {
    pending = pending.then(async () => {
      await writer?.close()
      writer = null
    })
    return pending
  }
  async function append(chunk) {
    if (!writer) {
      writer = await handle.createWritable({ keepExistingData: size > 0 })
      if (size) await writer.seek(size)
    }
    await writer.write(chunk)
    size += chunk.length
    progress(chunk.length)
  }
  job.flushers.add(commit)
  try {
    for await (const chunk of response.body) {
      await wait()
      if (expected && size + chunk.length > expected) throw Error('视频响应超出指定范围')
      pending = pending.then(() => append(chunk))
      await pending
    }
    if (size === offset || (expected && size !== expected)) throw Error('视频响应不完整')
    await commit()
    return handle.getFile()
  } catch (error) {
    if (size > offset && (!expected || size < expected)) await commit().catch(() => {})
    await writer?.abort().catch(() => {})
    throw error
  } finally {
    job.flushers.delete(commit)
  }
}

// 有些站点忽略 0-0 探测，但接受从指定偏移读到末尾的请求。
async function resumeStream(url, cache, request) {
  const prefix = await cache.read('full')
  if (!prefix) return
  const metadata = await cache.read('stream')
  if (!metadata) return
  const saved = JSON.parse(await metadata.text())
  const headers = { Range: 'bytes=' + prefix.size + '-' }
  if (saved.version) headers['If-Range'] = saved.version
  const response = await request(url, headers, '续传视频')
  if (response.status === 200) return { response, offset: 0 }
  const range = response.headers.get('Content-Range')
  const total = Number(range?.split('/')[1])
  const current = validator(response)
  if (
    response.status === 206 &&
    Number.isSafeInteger(total) &&
    total > prefix.size &&
    (!saved.total || saved.total === total) &&
    (!current || !saved.version || current === saved.version)
  ) {
    checkRange(range, prefix.size, total - 1, total)
    return { response, offset: prefix.size, total }
  }
  await response.body?.cancel()
}

async function prepare(url, cache, request) {
  const stream = await resumeStream(url, cache, request)
  if (stream?.offset) return stream
  const probe = stream?.response ?? (await request(url, { Range: 'bytes=0-0' }))
  const match = probe.headers.get('Content-Range')?.match(/^bytes 0-0\/(\d+)$/)
  if (probe.status !== 200) await probe.body?.cancel()
  if (probe.status === 206 && Number(match?.[1])) {
    const total = Number(match[1])
    if (!Number.isSafeInteger(total) || total > 1024 ** 4) throw Error('文件过大，请使用本地引擎')
    const version = validator(probe)
    const matched = await cache.select([url, total, version, chunkSize])
    return { total, version, saved: matched ? await cache.inventory() : new Map() }
  }
  const response = probe.status === 200 ? probe : await request(url, {}, '完整视频')
  if (response.status !== 200) {
    await response.body?.cancel()
    throw Error('视频响应不完整')
  }
  const total = response.headers.has('Content-Encoding')
    ? 0
    : Number(response.headers.get('Content-Length')) || 0
  const version = validator(response)
  await cache.select([url, total, version, 'full'])
  await cache.write('stream', JSON.stringify({ total, version }))
  return { response, offset: 0, total }
}

export async function direct(job, task, request, wait, send) {
  const { cache, pending } = job
  const { total, version, response, offset, saved } = await prepare(task.url, cache, request)
  job.total = total
  job.bytes = offset || 0
  let received = 0
  let last = performance.now()
  function progress(delta) {
    job.bytes += delta
    const bytes = job.bytes
    received += delta
    const now = performance.now()
    if (now - last < 350 && bytes !== total) return
    const speed = Math.round((1000 * received) / Math.max(1, now - last))
    send({ bytes, total, speed, progress: total ? bytes / total : 0 }).catch(() => {})
    last = now
    received = 0
  }

  if (response) {
    const handle = await cache.open('full')
    return [await receive(job, response, handle, offset, total, wait, progress)]
  }
  const parts = splitRanges(total, chunkSize)
  for (const [start, end] of parts) {
    const name = 'block-' + start
    const size = saved.get(name) || 0
    if (size > end - start + 1) saved.delete(name)
    else job.bytes += size
  }
  const files = []
  async function read([start, end]) {
    const handle = await cache.open('block-' + start)
    const length = end - start + 1
    let offset = saved.get('block-' + start) || 0
    if (offset === length) return handle.getFile()
    for (let attempt = 0; ; attempt++) {
      try {
        await wait()
        const headers = { Range: 'bytes=' + (start + offset) + '-' + end }
        if (version) headers['If-Range'] = version
        const response = await request(task.url, headers)
        // 某些小文件只响应探测范围，实际请求直接返回完整文件。
        const full = response.status === 200 && parts.length === 1
        const current = validator(response)
        if ((!full && response.status !== 206) || (version && current && current !== version)) {
          await response.body?.cancel()
          throw Error('视频源已变化，请重试')
        }
        if (full) {
          job.bytes -= offset
          offset = 0
        } else {
          checkRange(response.headers.get('Content-Range'), start + offset, end, total)
        }
        return await receive(job, response, handle, offset, length, wait, progress)
      } catch (error) {
        if (attempt >= 2 || job.controller.signal.aborted || [401, 403].includes(error.status))
          throw error
        offset = (await handle.getFile()).size
        await new Promise((resolve) => setTimeout(resolve, 400 * 2 ** attempt))
      }
    }
  }
  function start(part) {
    const work = read(part)
    pending.add(work)
    return work.finally(() => pending.delete(work))
  }
  await ordered(parts, Math.min(task.threads, 32), start, (file) => files.push(file))
  return files
}
