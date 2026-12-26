import { checkRange, ordered, splitRanges } from './stream.js'
import { AdaptiveLimit, deferRequests, withSlot } from './concurrency.js'
import { checkSpace } from './checkpoint.js'

const MiB = 1024 ** 2
export function blockSize(total) {
  if (total >= 8192 * MiB) return 16 * MiB
  if (total >= 2048 * MiB) return 8 * MiB
  if (total >= 512 * MiB) return 4 * MiB
  return 2 * MiB
}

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

// 缺少版本标识时，比对已落盘数据首尾各 16 KiB。无法核对则重新下载。
async function matchesSample(request, url, file, base, offset, total) {
  const end = Math.min(file.size, offset + 16384)
  if (end <= offset) return false
  let response
  try {
    response = await request(url, { Range: 'bytes=' + (base + offset) + '-' + (base + end - 1) }, '校验断点')
    if (response.status !== 206) return false
    const range = response.headers.get('Content-Range')
    const length = Number(range?.split('/')[1])
    if (!Number.isSafeInteger(length) || length < base + end || (total && length !== total)) return false
    checkRange(range, base + offset, base + end - 1, length)
    const remote = new Uint8Array(await response.arrayBuffer())
    const local = new Uint8Array(await file.slice(offset, end).arrayBuffer())
    return remote.length === local.length && remote.every((byte, index) => byte === local[index])
  } catch (error) {
    if (error.name === 'AbortError' || [429, 503].includes(error.status)) throw error
    return false
  } finally {
    if (response && !response.bodyUsed) await response.body?.cancel()
  }
}

async function verifyCache(request, url, cache, blocks, total) {
  const first = blocks[0]
  const last = blocks.at(-1)
  const head = await cache.read(first.name)
  if (!head || !(await matchesSample(request, url, head, first.start, 0, total))) return false
  if (first === last && head.size <= 16384) return true
  const tail = await cache.read(last.name)
  return tail && matchesSample(request, url, tail, last.start, Math.max(0, tail.size - 16384), total)
}

// 有些站点忽略 0-0 探测，但接受从指定偏移读到末尾的请求。
async function resumeStream(url, cache, request) {
  const prefix = await cache.read('full')
  if (!prefix) return
  const metadata = await cache.read('stream')
  if (!metadata) return
  const saved = JSON.parse(await metadata.text())
  const prefixBlock = [{ name: 'full', start: 0 }]
  if (!saved.version && !(await verifyCache(request, url, cache, prefixBlock, saved.total))) return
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
    (!saved.version || current === saved.version)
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
    const marker = await cache.read('block-size')
    // 旧版只有 source 摘要，默认尝试 2 MiB 的旧布局。
    const recorded = Number(await marker?.text())
    const previous = [2, 4, 8, 16].includes(recorded / MiB) ? recorded : 2 * MiB
    const layout = [url, total, version, previous]
    const matched = await cache.select(layout)
    const chunkSize = matched ? previous : blockSize(total)
    if (chunkSize !== previous) await cache.select([url, total, version, chunkSize])
    const saved = matched ? await cache.inventory() : new Map()
    if (!version && saved.size) {
      const blocks = [...saved.keys()].filter((name) => name.startsWith('block-'))
        .map((name) => ({ name, start: Number(name.slice(6)) })).sort((a, b) => a.start - b.start)
      if (!blocks.length || !(await verifyCache(request, url, cache, blocks, total))) {
        await cache.select(layout, true)
        saved.clear()
      }
    }
    await cache.write('block-size', String(chunkSize))
    return { total, version, saved, chunkSize }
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
  await cache.select([url, total, version, 'full'], true)
  await cache.write('stream', JSON.stringify({ total, version }))
  return { response, offset: 0, total }
}

export async function direct(job, task, request, wait, send) {
  const { cache, pending } = job
  const limit = new AdaptiveLimit(task.threads)
  const { signal } = job.controller
  async function probe(...args) {
    for (let attempt = 0; ; attempt++) {
      await wait()
      try {
        return await withSlot(task.url, limit, signal, () => request(...args))
      } catch (error) {
        if (attempt >= 2 || signal.aborted || ![429, 503].includes(error.status)) throw error
        deferRequests(limit, limit.retryDelay(error, attempt))
      }
    }
  }
  const { total, version, response, offset, saved, chunkSize } = await prepare(task.url, cache, probe)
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
    await checkSpace(total)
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
  await checkSpace(total - job.bytes)
  async function read([start, end]) {
    const name = 'block-' + start
    const handle = await cache.open(name)
    const length = end - start + 1
    let offset = saved.get(name) || 0
    if (offset === length) return handle.getFile()
    let attempt = 0
    async function transfer() {
      const started = performance.now()
      if (attempt && offset && !version) {
        const matches = await verifyCache(request, task.url, cache, [{ name, start }], total)
        if (!matches) throw new DOMException('视频源已变化，请重试', 'InvalidStateError')
      }
      const headers = { Range: 'bytes=' + (start + offset) + '-' + end }
      if (version) headers['If-Range'] = version
      const response = await request(task.url, headers)
      const full = response.status === 200 && parts.length === 1
      const current = validator(response)
      if ((!full && response.status !== 206) || (version && current && version !== current)) {
        await response.body?.cancel()
        throw new DOMException('视频源已变化，请重试', 'InvalidStateError')
      }
      if (full) {
        job.bytes -= offset
        offset = 0
      } else {
        checkRange(response.headers.get('Content-Range'), start + offset, end, total)
      }
      let written = offset
      try {
        const file = await receive(job, response, handle, offset, length, wait, (size) => {
          written += size
          progress(size)
        })
        const now = performance.now()
        limit.record(length - offset, now - started, now)
        return file
      } catch (error) {
        offset = (await handle.getFile()).size
        job.bytes += offset - written
        throw error
      }
    }
    async function tryBlock() {
      try {
        return await transfer()
      } catch (error) {
        if (attempt >= 2 || signal.aborted || [401, 403, 404].includes(error.status) ||
            ['QuotaExceededError', 'InvalidStateError'].includes(error.name)) throw error
        // 在释放当前名额前暂停整个任务的补位，避免其他工作线程抢先重试。
        deferRequests(limit, limit.retryDelay(error, attempt++))
      }
    }
    while (true) {
      await wait()
      const file = await withSlot(task.url, limit, signal, tryBlock)
      if (file) return file
    }
  }
  function start(part) {
    const work = read(part)
    pending.add(work)
    return work.finally(() => pending.delete(work))
  }
  try {
    return await ordered(parts, limit.maximum, start)
  } finally {
    clearTimeout(limit.timer)
  }
}
