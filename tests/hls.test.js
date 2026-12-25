import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { parseHls } from '../public/stream.js'
import { HlsPipeline, AdaptiveLimit } from '../public/hls.js'

const base = 'https://example.org/list.m3u8'
function playlist(count) {
  const lines = Array.from({ length: count }, (_, i) => '#EXTINF:1,\n' + i + '.ts')
  return parseHls(['#EXTM3U', ...lines, '#EXT-X-ENDLIST'].join('\n'), base)
}

test('标准 AES-128 使用媒体序号作默认 IV，轮换密钥并支持切回明文', async () => {
  const list = parseHls(
    [
      '#EXTM3U',
      '#EXT-X-MEDIA-SEQUENCE:255',
      '#EXT-X-KEY:METHOD=AES-128,URI="key1"',
      '#EXTINF:1,',
      '0.ts',
      '#EXT-X-KEY:METHOD=AES-128,URI="key1",IV=0x100',
      '#EXTINF:1,',
      '1.ts',
      '#EXT-X-KEY:METHOD=AES-128,URI="key2",IV=0x20',
      '#EXTINF:1,',
      '2.ts',
      '#EXT-X-KEY:METHOD=NONE',
      '#EXTINF:1,',
      '3.ts',
      '#EXT-X-ENDLIST',
    ].join('\n'),
    base,
  )
  assert.equal(list.files.length, 4)
  const resources = new Map()
  for (const name of ['key1', 'key2'])
    resources.set(name, crypto.getRandomValues(new Uint8Array(16)))
  for (const [index, name, suffix] of [
    [0, 'key1', 255],
    [1, 'key1', 256],
    [2, 'key2', 32],
  ]) {
    const key = await crypto.subtle.importKey('raw', resources.get(name), 'AES-CBC', false, [
      'encrypt',
    ])
    const iv = new Uint8Array(16)
    new DataView(iv.buffer).setUint32(12, suffix)
    resources.set(
      index + '.ts',
      await crypto.subtle.encrypt({ name: 'AES-CBC', iv }, key, Uint8Array.of(index)),
    )
  }
  resources.set('3.ts', Uint8Array.of(3))
  let keys = 0
  const pipeline = new HlsPipeline(
    { video: list },
    4,
    async (url) => {
      const name = new URL(url).pathname.slice(1)
      if (name.startsWith('key')) keys++
      return new Response(resources.get(name))
    },
    new AbortController().signal,
  )
  const actual = []
  for (const file of list.files)
    actual.push(...new Uint8Array(await (await pipeline.get(file)).arrayBuffer()))
  assert.deepEqual(actual, [0, 1, 2, 3])
  assert.equal(keys, 2)
})

test('普通 HLS 支持 32 路，首片缓慢时预取有界，暂停后停止补位并按序输出', async () => {
  const list = playlist(100)
  const gate = Promise.withResolvers()
  let requests = 0
  const pipeline = new HlsPipeline(
    { video: list },
    32,
    async (url) => {
      requests++
      await gate.promise
      return new Response(new URL(url).pathname)
    },
    new AbortController().signal,
  )
  const first = pipeline.get(list.files[0])
  await tick()
  assert.equal(requests, 32)
  pipeline.pause()
  gate.resolve()
  assert.equal(await (await first).text(), '/0.ts')
  await tick()
  assert.equal(requests, 32)
  pipeline.resume()
  await tick()
  assert.ok(requests > 32 && requests <= 65)
  for (let i = 1; i < 100; i++)
    assert.equal(await (await pipeline.get(list.files[i])).text(), '/' + i + '.ts')
  assert.equal(requests, 100)
})

test('限流时成批降并发，吞吐恢复后上调，到达上限后保持，吞吐下降且延迟上升时回退', async () => {
  const limit = new AdaptiveLimit(8, 0)
  limit.backoff(50)
  limit.backoff(60)
  assert.equal(limit.current, 4)
  for (let i = 1; i <= 100; i++) limit.record(1000, 100, i * 200)
  assert.equal(limit.current, 8)
  for (let i = 101; i <= 108; i++) limit.record(100, 600, i * 200)
  assert.ok(limit.current < 8)
})

test('取消任务时终止排队和重试，拒绝等待中的读取', async () => {
  const controller = new AbortController()
  const list = playlist(10)
  let requests = 0
  const pipeline = new HlsPipeline(
    { video: list },
    4,
    async () => {
      requests++
      throw Object.assign(Error('HTTP 429'), { status: 429 })
    },
    controller.signal,
  )
  const pending = pipeline.get(list.files[0])
  await tick()
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(requests, 4)
})
