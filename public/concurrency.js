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

  retryDelay(error, attempt) {
    if ([429, 503].includes(error.status) || error.name === 'TimeoutError' || error instanceof TypeError) {
      this.backoff(performance.now())
    }
    return Math.max(error.retryAfter || 0, 400 * 2 ** attempt + Math.random() * 100)
  }
}

// 离屏文档内共享分块和分片的名额。暂停时保留已打开的连接，让出调度名额。
const running = new Set()
const waiting = new Set()
const paused = new Set()

function pump() {
  const origins = new Map()
  const counts = new Map()
  let total = 0
  function count(slot) {
    total++
    origins.set(slot.origin, (origins.get(slot.origin) || 0) + 1)
    counts.set(slot.limit, (counts.get(slot.limit) || 0) + 1)
  }
  for (const slot of running) {
    if (!paused.has(slot.signal)) count(slot)
  }
  for (const slot of waiting) {
    if (total >= 48) break
    if (paused.has(slot.signal) || slot.limit.blocked) continue
    if (origins.get(slot.origin) >= 32 || counts.get(slot.limit) >= slot.limit.current) continue
    waiting.delete(slot)
    running.add(slot)
    count(slot)
    slot.resolve()
  }
}

export function setPaused(signal, value) {
  if (value) paused.add(signal)
  else paused.delete(signal)
  pump()
}

export function deferRequests(limit, delay, resume) {
  const deadline = performance.now() + delay
  if (limit.blocked >= deadline) return
  clearTimeout(limit.timer)
  limit.blocked = deadline
  limit.timer = setTimeout(() => {
    limit.blocked = 0
    pump()
    resume?.()
  }, delay)
}

export async function withSlot(url, limit, signal, transfer) {
  signal.throwIfAborted()
  const slot = { origin: new URL(url).origin, limit, signal, ...Promise.withResolvers() }
  const cancel = () => slot.reject(signal.reason)
  signal.addEventListener('abort', cancel, { once: true })
  waiting.add(slot)
  pump()
  try {
    await slot.promise
    signal.throwIfAborted()
    return await transfer()
  } finally {
    signal.removeEventListener('abort', cancel)
    waiting.delete(slot)
    running.delete(slot)
    pump()
  }
}
