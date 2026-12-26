import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as timer } from 'node:timers'

test('本地任务取消以引擎最终回执为准，未启动任务直接移出队列', async (t) => {
  let receive
  let tasks = []
  const cancellations = []
  const port = {
    onDisconnect: { addListener() {} },
    onMessage: {
      addListener(listener) {
        receive = listener
      },
    },
    postMessage({ action, id }) {
      if (action === 'ping') receive({ state: 'ready' })
      if (action === 'cancel') cancellations.push(id)
    },
  }
  const session = {
    async set(data) {
      tasks = structuredClone(data.tasks)
    },
  }
  globalThis.chrome = { runtime: { connectNative: () => port }, storage: { session, local: { async set() {} } } }
  t.after(() => delete globalThis.chrome)
  // 引擎空闲计时器无需阻塞 Node 退出。
  t.mock.method(globalThis, 'setTimeout', (...args) => timer(...args).unref())
  const { enqueue, command, update } = await import('../public/tasks.js')
  const tab = { url: 'https://example.org/' }
  const items = [1, 2, 3, 4, 5, 6].map((n) => ({ url: tab.url + n, kind: 'DASH' }))
  const settings = { engine: 'auto', threads: 4, quality: 0 }
  const { added } = await enqueue(items, tab, settings)
  const [publishing, paused, next, queued] = added
  const task = (id) => tasks.find((entry) => entry.id === id)
  await command('pause', next)
  assert.equal(task(next).state, 'paused')
  await command('resume', next)
  assert.equal(task(next).state, 'queued')
  await command('cancel', queued)
  assert.equal(task(queued).state, 'cancelled')
  assert.deepEqual(cancellations, [])

  await command('cancel', publishing)
  assert.equal(task(publishing).state, 'cancelling')
  assert.equal(task(next).state, 'queued')
  await update({ id: publishing, state: 'done', filename: 'saved.mp4' })
  assert.equal(task(publishing).state, 'done')
  assert.equal(task(publishing).filename, 'saved.mp4')
  assert.equal(task(next).state, 'running')

  await command('pause', paused)
  await update({ id: paused, state: 'paused' })
  await command('cancel', paused)
  await update({ id: paused, state: 'cancelled' })
  assert.equal(task(paused).state, 'cancelled')

  await command('pause', next)
  await update({ id: next, state: 'paused' })
  await command('resume', next)
  assert.equal(task(next).state, 'queued')
  await command('cancel', next)
  assert.deepEqual(cancellations, [publishing, paused, next])
  await update({ id: next, state: 'cancelled' })
  assert.equal(task(next).state, 'cancelled')
})


test('高频进度合并持久化，暂停立即提交，重试跳过相同地址的活动任务', async (t) => {
  const snapshots = []
  const session = { async set() {}, async get() { return {} } }
  const local = { async set(data) { snapshots.push(structuredClone(data.recoverable)) } }
  const runtime = {
    async getContexts() { return [{}] },
    async sendMessage(message) { return message.action === 'cleanup' ? true : [] },
  }
  globalThis.chrome = { storage: { session, local }, runtime }
  t.after(() => delete globalThis.chrome)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { enqueue, command, update } = await import('../public/tasks.js?progress')
  const tab = { url: 'https://example.org/', id: 1 }
  const items = [{ url: tab.url + 'main.m3u8', kind: 'HLS' }]
  const settings = { engine: 'browser', threads: 4, quality: 720 }
  const { added: [id] } = await enqueue(items, tab, settings)
  for (let bytes = 1; bytes <= 20; bytes++) await update({ id, bytes })
  assert.equal(snapshots.length, 1)
  t.mock.timers.tick(3000)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(snapshots.length, 2)
  assert.equal(snapshots.at(-1)[0].bytes, 20)
  await update({ id, bytes: 25 })
  await command('pauseAll')
  assert.equal(snapshots.at(-1)[0].bytes, 25)
  assert.equal(snapshots.at(-1)[0].state, 'paused')
  await command('resumeAll')
  await update({ id, state: 'error', error: '网络中断' })
  await enqueue(items, tab, { ...settings, quality: 1080 })
  await assert.rejects(command('resume', id), /已有下载/)
  assert.equal((await command('retryAll')).skipped, 1)
  assert.deepEqual(snapshots.at(-1).map((task) => task.state), ['running', 'error'])
})

test('本地引擎离线时保留待清理编号，重连且收到回执后删除', async (t) => {
  let saved = [{ id: 'pending', state: 'error', engine: 'native', bytes: 100 }]
  let online = false
  const sent = []
  const local = {
    async get() { return { recoverable: saved } },
    async set(data) { saved = structuredClone(data.recoverable) },
    async setAccessLevel() {},
  }
  const session = { async set() {}, async get() { return {} } }
  function connectNative() {
    let disconnect, receive
    return {
      onDisconnect: { addListener(fn) { disconnect = fn } },
      onMessage: { addListener(fn) { receive = fn } },
      postMessage(message) {
        if (message.action === 'ping') {
          queueMicrotask(() => online ? receive({ state: 'ready' }) : disconnect())
        } else sent.push(message)
      },
    }
  }
  globalThis.chrome = {
    storage: { local, session },
    runtime: { connectNative, async getContexts() { return [] } },
  }
  t.after(() => delete globalThis.chrome)
  t.mock.method(globalThis, 'setTimeout', (...args) => timer(...args).unref())
  const { init, command, nativeReady, update } = await import('../public/tasks.js?cleanup')
  await init()
  assert.equal((await command('clear')).pending, 1)
  assert.equal(saved[0].clearing, true)
  online = true
  await nativeReady()
  assert.deepEqual(sent, [{ action: 'cancel', id: 'pending' }])
  assert.equal(saved.length, 1)
  await update({ id: 'pending', state: 'cancelled' })
  assert.deepEqual(saved, [])
})
