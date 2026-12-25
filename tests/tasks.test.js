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
