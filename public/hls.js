import { checkRange } from './stream.js'

// 每个任务共用一个上限。一次拥塞期间的多个并发失败只降一次。
export class AdaptiveLimit {
  constructor(maximum, now = performance.now()) {
    this.maximum = Math.min(32, Math.max(1, Math.floor(maximum) || 8))
    this.current = this.maximum
    this.cooldown = 0
    this.reset(now)
  }

  reset(now) {
    this.start = now
    this.bytes = this.duration = this.count = 0
  }

  backoff(now) {
    if (now >= this.cooldown) this.current = Math.max(1, Math.floor(this.current / 2))
    this.cooldown = now + 3000
    this.previous = null
    this.reset(now)
  }

  record(bytes, duration, now) {
    this.bytes += bytes
    this.duration += duration
    this.count++
    if (now - this.start < 1200 || this.count < 2) return
    const rate = this.bytes / (now - this.start)
    const latency = this.duration / this.count
    const last = this.previous
    if (last && rate < last.rate * 0.75 && latency > last.latency * 1.4) {
      this.backoff(now)
      return
    }
    if (last && now >= this.cooldown && rate >= last.rate * 0.9) {
      this.current = Math.min(this.maximum, this.current + 1)
    }
    this.previous = { rate, latency }
    this.reset(now)
  }
}

// RFC 8216：省略 IV 时使用 128 位大端媒体序号。
async function decrypt(file, blob, key) {
  const hex = (file.key.iv?.slice(2) ?? file.sequence.toString(16)).padStart(32, '0')
  const iv = Uint8Array.from(hex.match(/../g), (pair) => parseInt(pair, 16))
  const data = await blob.arrayBuffer()
  try {
    const clear = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, key, data)
    return new Blob([clear])
  } catch {
    throw Error('HLS 分片解密失败，请确认密钥和分片是否有效')
  }
}

export class HlsPipeline {
  constructor(tracks, threads, request, signal, checkpoint, saved) {
    this.lanes = Object.values(tracks).map(({ files }) => ({ files, index: 0 }))
    this.limit = new AdaptiveLimit(threads)
    this.request = request
    this.signal = signal
    this.checkpoint = checkpoint
    this.pending = new Set()
    this.keys = new Map()
    this.cache = new Map()
    this.completed = new WeakSet()
    this.priority = []
    this.buffered = 0
    this.running = 0
    this.active = 0
    this.bytes = 0
    this.duration = 0
    this.count = 0
    this.restored = 0
    this.savedBytes = 0
    this.total = 0
    this.encrypted = false
    for (const { files } of this.lanes) {
      for (const file of files) {
        if (!file.init) this.total++
        if (file.key) this.encrypted = true
        const size = saved?.get(file.name)
        if (size) {
          this.savedBytes += size
          if (!file.init) this.restored++
        }
      }
    }
    signal.addEventListener('abort', () => this.close(signal.reason), { once: true })
  }

  pause() {
    this.paused = true
  }

  resume() {
    this.paused = false
    this.limit.reset(performance.now())
    this.pump()
  }

  close(error = new DOMException('HLS 任务已结束', 'AbortError')) {
    clearTimeout(this.timer)
    this.closed = error
    for (const entry of this.cache.values()) entry.resolve({ error })
    this.cache.clear()
    this.keys.clear()
    this.priority.length = 0
  }

  entry(file) {
    const entry = { file, attempts: 0, ...Promise.withResolvers() }
    this.cache.set(file, entry)
    return entry
  }

  async get(file) {
    this.signal.throwIfAborted()
    if (this.closed) throw this.closed
    let entry = this.cache.get(file)
    if (!entry) {
      entry = this.entry(file)
      this.priority.push(entry)
    }
    this.pump()
    const { blob, error } = await entry.promise
    if (error) throw error
    if (this.cache.delete(file)) this.buffered -= blob.size
    this.pump()
    return blob
  }

  next() {
    // 封装器可能先探测末片。显式请求优先，预取只向前推进，音频和视频轮流补位。
    if (this.priority.length) return this.priority.shift()
    if (this.cache.size >= this.limit.current * 2 || this.buffered >= 64 * 1024 ** 2) return
    while (this.lanes.length) {
      const lane = this.lanes.shift()
      if (lane.index >= lane.files.length) continue
      this.lanes.push(lane)
      const file = lane.files[lane.index++]
      if (!this.cache.has(file) && !this.completed.has(file)) return this.entry(file)
    }
  }

  pump() {
    if (this.closed || this.paused || this.timer) return
    while (this.running < this.limit.current) {
      const entry = this.next()
      if (!entry) return
      this.running++
      const load = this.load(entry.file)
      this.pending.add(load)
      load
        .then(
          (blob) => {
            if (this.closed) return
            this.buffered += blob.size
            this.completed.add(entry.file)
            entry.resolve({ blob })
          },
          (error) => this.failed(entry, error),
        )
        .finally(() => {
          this.pending.delete(load)
          this.running--
          this.pump()
        })
    }
  }

  failed(entry, error) {
    if (this.closed) return
    if (entry.attempts >= 2 || [401, 403, 404].includes(error.status)) {
      entry.resolve({ error })
      return
    }
    if (
      [429, 503].includes(error.status) ||
      error.name === 'TimeoutError' ||
      error instanceof TypeError
    ) {
      this.limit.backoff(performance.now())
    }
    // 重试同样经过调度器，避免降速后所有失败请求同时重发。
    this.priority.push(entry)
    const delay = Math.max(error.retryAfter || 0, 400 * 2 ** entry.attempts)
    entry.attempts++
    const deadline = performance.now() + delay
    if (this.timer && this.deadline >= deadline) return
    clearTimeout(this.timer)
    this.deadline = deadline
    this.timer = setTimeout(() => {
      this.timer = null
      this.pump()
    }, delay)
  }

  async load(file) {
    if (this.checkpoint) {
      const cached = await this.checkpoint.read(file.name)
      if (cached) return cached
    }
    let key
    if (file.key) {
      const url = file.key.url
      if (!this.keys.has(url)) {
        // 同一密钥可配多个 IV。仅在当前任务内复用密钥请求，限制轮换时的缓存量。
        if (this.keys.size >= 64) this.keys.delete(this.keys.keys().next().value)
        const pending = this.loadKey(url).catch((error) => {
          if (this.keys.get(url) === pending) this.keys.delete(url)
          throw error
        })
        this.keys.set(url, pending)
      }
      key = await this.keys.get(url)
    }
    this.signal.throwIfAborted()
    if (this.closed) throw this.closed
    const started = performance.now()
    this.active++
    let blob
    try {
      blob = await this.download(file)
    } finally {
      this.active--
    }
    const now = performance.now()
    const result = key ? await decrypt(file, blob, key) : blob
    if (this.checkpoint) {
      await this.checkpoint.write(file.name, result)
      this.savedBytes += result.size
    }
    if (!file.init && !this.completed.has(file)) {
      this.duration += now - started
      this.count++
      this.limit.record(blob.size, now - started, now)
    }
    return result
  }

  async loadKey(url) {
    const response = await this.request(url, {}, 'HLS 密钥')
    const raw = await response.arrayBuffer()
    if (response.status !== 200 || raw.byteLength !== 16)
      throw Error('未获得有效的 HLS AES-128 密钥')
    return crypto.subtle.importKey('raw', raw, 'AES-CBC', false, ['decrypt'])
  }

  async download({ url, range }) {
    const headers = range ? { Range: 'bytes=' + range.start + '-' + range.end } : {}
    const response = await this.request(url, headers, 'HLS 分片')
    if (response.status !== (range ? 206 : 200)) {
      await response.body?.cancel()
      throw Error(range ? '服务器未返回指定的分片范围' : '分片响应不完整')
    }
    // 按到达的字节统计网络吞吐，封装器的写盘节奏不会影响这个读数。
    const stream = response.body.pipeThrough(
      new TransformStream({
        transform: (chunk, controller) => {
          this.bytes += chunk.byteLength
          controller.enqueue(chunk)
        },
      }),
    )
    const data = await new Response(stream).blob()
    if (!data.size) throw Error('视频分片为空')
    if (range) {
      const header = response.headers.get('Content-Range')
      const total = Number(header?.split('/')[1])
      if (!(total > range.end)) throw Error('分片范围无效')
      checkRange(header, range.start, range.end, total, data.size)
    }
    return data
  }
}
