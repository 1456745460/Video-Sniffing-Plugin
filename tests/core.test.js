import test from 'node:test'
import assert from 'node:assert/strict'
import { blockSize } from '../public/direct.js'
import { checkSpace } from '../public/checkpoint.js'
import { AdaptiveLimit, withSlot } from '../public/concurrency.js'
import { detect, merge, engineFor } from '../public/media.js'
import { downloadName, filename } from '../public/naming.js'
import { parseHls, ordered, checkRange, splitRanges } from '../public/stream.js'

const url = 'https://cdn.example/v?id=23'

test('冷启动时明确的时序 MIME 可修正播放器猜测，保留网络响应格式', () => {
  const video = { url, kind: 'MP4', height: 720 }
  const items = merge(merge([], video, 'video'), detect(url, 'video/webm'), 'timing')
  assert.equal(items[0].kind, 'WEBM')
  assert.equal(items[0].height, 720)
  const response = merge(items, detect(url, 'application/dash+xml'))
  const replay = merge(response, video, 'video')
  assert.equal(merge(replay, detect(url, 'video/webm'), 'timing')[0].kind, 'DASH')
  const confirmed = merge(merge([], { ...video, size: 0 }, 'video'), detect(url, 'video/mp4'))
  assert.equal(merge(confirmed, detect(url, 'video/webm'), 'timing')[0].kind, 'MP4')
})

test('无后缀媒体按 MIME 识别，并从 Content-Range 取完整大小', () => {
  const item = detect(url, 'video/mp4; charset=binary', '8192', 'bytes 0-8191/45000000')
  assert.equal(item.kind, 'MP4')
  assert.equal(item.size, 45000000)
  assert.equal(detect(url, 'application/vnd.apple.mpegurl').kind, 'HLS')
  assert.equal(detect(url, 'application/dash+xml').kind, 'DASH')
  assert.equal(detect('https://a/v.M3U8?a=4').kind, 'HLS')
})

test('排除单独分片、非 HTTP 协议、登录页及图片', () => {
  for (const src of [
    'https://cdn.example/2.m4s',
    'https://cdn.example/a.ts',
    'blob:https://a/x.mp4',
    'file:///x.mp4',
  ]) {
    assert.equal(detect(src, 'video/mp4'), null)
  }
  assert.equal(detect('https://a/a.mp4', 'text/html'), null)
  assert.equal(detect('https://a/z.jpg', 'image/jpeg'), null)
  assert.equal(detect('https://a/videoplayback?range=0-500', 'video/mp4'), null)
  assert.equal(
    detect('https://a/movie.mp4', 'application/octet-stream', '', 'bytes 1-2/10').size,
    10,
  )
})

test('智能命名按视频匹配结构化标题，清理播放状态和站点后缀', () => {
  const item = { url: 'https://cdn.example/Index.m3u8?token=123' }
  const page = { title: '正在播放《长夜微光》第12集 - 高清在线观看 - XX影视' }
  assert.equal(downloadName(item, page).title, '长夜微光 第12集')
  page.heading = '正文标题'
  page.ogTitle = '分享标题'
  assert.equal(downloadName(item, page).title, '分享标题')
  page.videos = [{ name: '其他', url: 'https://cdn.example/2' }, { name: '课程', url: item.url }]
  assert.equal(downloadName(item, page).title, '课程')
  assert.equal(downloadName({ ...item, title: '选集' }, page).title, '选集')
  assert.equal(downloadName({ ...item, customName: '手动.mp4' }, page, '{site}').title, '手动')
})

test('过滤通用名称和随机串，按可读资源名或来源站点及本地时间兜底', () => {
  const now = new Date(2026, 11, 28, 15, 3, 6)
  const page = { url: 'https://www.example.com/watch', title: 'Loading...' }
  for (const name of ['Index.m3u8', 'master.m3u8', 'playlist.m3u8', 'video.mp4', '123456789.mp4',
    'a8c912bfe7390d23.mp4', '550e8400-e29b-41d4-a716-446655440000.mp4', '%FE.mp4']) {
    const item = { url: 'https://cdn.example/' + name }
    assert.equal(downloadName(item, page, '{title}', 1, now).title, 'example.com_20261228_150306')
  }
  const item = { url: 'https://cdn.example/%E8%AF%BE%E7%A8%8B.mp4' }
  assert.equal(downloadName(item, page).title, '课程')
})

test('模板固定批次日期、序号，画质未知时省去空括号，手动输入和网页数据不二次展开', () => {
  const item = { url: 'https://cdn.example/Index.m3u8', title: '测试{date}' }
  const page = { url: 'https://www.example.com', title: '网页' }
  const template = '{index} {title} {pageTitle} {site} {original} {date} {time} [{quality}]'
  const name = downloadName(item, page, template, 3, new Date(2026, 0, 2, 3, 4, 5))
  assert.equal(name.title, '03 测试{date} 网页 example.com Index 2026-01-02 03-04-05')
  assert.equal(filename(name.qualityParts.join('720P'), 'mp4'), name.title + ' [720P].mp4')
  assert.equal(filename('课程.m3u8.mp4', 'mp4'), '课程.mp4')
  assert.equal(filename('🎥'.repeat(100), 'mp4'), '🎥'.repeat(52) + '.mp4')
})

test('重复响应保留已知尺寸和画质，限制单页列表', () => {
  let items = merge([], { url, height: 1080, size: 1234 })
  items = merge(items, { url, size: 0, title: '测试' })
  assert.equal(items.length, 1)
  assert.equal(items[0].size, 1234)
  assert.equal(items[0].height, 1080)
  assert.equal(items[0].title, '测试')
  for (let i = 0; i < 100; i++) items = merge(items, { url: url + i })
  assert.ok(items.length <= 60)
})

test('文件名跨平台安全，分流按能力和用户设置决定', () => {
  assert.doesNotMatch(filename('../a:b\\c*?', 'mp4'), /[\\/:*?]|^\./)
  assert.notEqual(filename('CON', 'mp4'), 'CON.mp4')
  assert.equal(engineFor('DASH', false, 'auto'), 'blocked')
  assert.equal(engineFor('HLS', true, 'auto'), 'native')
  assert.equal(engineFor('MP4', true, 'auto'), 'browser')
  assert.equal(engineFor('PAGE', true, 'browser'), 'blocked')
})

test('多码率选择最高可用画质且遵守上限，支持相对路径', () => {
  const text =
    '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000,RESOLUTION=1920x1080\nhi/list.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=900,RESOLUTION=1280x720\nlo.m3u8'
  assert.equal(parseHls(text, url, 720).next, 'https://cdn.example/lo.m3u8')
  assert.equal(parseHls(text, url, 0).next, 'https://cdn.example/hi/list.m3u8')
})

test('按顺序拼接 fMP4 初始化段与音画同轨分片', () => {
  const text =
    '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2,\n01.m4s\n#EXTINF:1,\n02.m4s\n#EXT-X-ENDLIST'
  const list = parseHls(text, url, 0)
  assert.deepEqual(list.parts, [
    'https://cdn.example/init.mp4',
    'https://cdn.example/01.m4s',
    'https://cdn.example/02.m4s',
  ])
  assert.equal(list.ext, 'mp4')
})

test('根据画质匹配独立音频组，优先默认音轨', () => {
  const text = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="en",URI="other.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",URI="a.m3u8"',
    '#EXT-X-MEDIA:URI="b.m3u8",GROUP-ID="a",TYPE=AUDIO,DEFAULT=YES',
    '#EXT-X-STREAM-INF:BANDWIDTH=20,RESOLUTION=1920x1080,AUDIO="en"',
    'hi.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=10,RESOLUTION=1280x720,AUDIO="a"',
    'lo.m3u8',
  ].join('\n')
  assert.equal(parseHls(text, url, 720).audio, 'https://cdn.example/b.m3u8')
  assert.equal(parseHls(text, url).audio, 'https://cdn.example/other.m3u8')
})

test('HLS 点播支持字节范围、时间轴切换与标准 AES-128', () => {
  for (const tag of [
    '#EXT-X-KEY:METHOD=AES-128,URI="k"',
    '#EXT-X-BYTERANGE:5@0',
    '#EXT-X-DISCONTINUITY',
    '#EXT-X-MAP:URI="init.mp4",BYTERANGE="5@0"',
  ]) {
    const list = parseHls('#EXTM3U\n' + tag + '\n#EXTINF:3,\n1.ts\n#EXT-X-ENDLIST', url)
    assert.ok(list.remux)
  }
})

test('拒绝会产生损坏文件的清单', () => {
  for (const tag of [
    '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="k"',
    '#EXT-X-KEY:METHOD=AES-128,URI="k",KEYFORMAT="com.apple.streamingkeydelivery"',
    '#EXT-X-KEY:METHOD=AES-128,URI="file:///secret"',
    '#EXT-X-BYTERANGE:5',
    '#EXT-X-MEDIA:TYPE=AUDIO,URI="a"',
    '#EXT-X-GAP',
  ]) {
    assert.throws(() => parseHls('#EXTM3U\n' + tag + '\n#EXTINF:3,\n1.ts\n#EXT-X-ENDLIST', url))
  }
  assert.throws(() =>
    parseHls('#EXTM3U\n#EXT-X-MEDIA:URI="a",TYPE=AUDIO\n#EXTINF:3,\n1.ts\n#EXT-X-ENDLIST', url),
  )
  assert.throws(() => parseHls('#EXTM3U\n#EXTINF:3,\n1.ts', url), /直播/)
  assert.throws(() => parseHls('#EXTM3U\n#EXTINF:3,\nfile:///a\n#EXT-X-ENDLIST', url))
})

test('分块覆盖尾字节，拒绝错误范围或被截断的响应', () => {
  assert.deepEqual(splitRanges(10, 4), [
    [0, 3],
    [4, 7],
    [8, 9],
  ])
  checkRange('bytes 4-7/10', 4, 7, 10, 4)
  assert.throws(() => checkRange('bytes 0-3/10', 4, 7, 10, 4))
  assert.throws(() => checkRange('bytes 4-7/10', 4, 7, 10, 3))
})

test('有界并发下即使请求乱序也按原顺序写盘', async () => {
  let active = 0,
    peak = 0
  const result = []
  await ordered(
    [30, 5, 15, 10],
    2,
    async (delay) => {
      peak = Math.max(++active, peak)
      await new Promise((resolve) => setTimeout(resolve, delay))
      active--
      return delay
    },
    async (n) => result.push(n),
  )
  assert.equal(peak, 2)
  assert.deepEqual(result, [30, 5, 15, 10])
})


test('直链按文件大小选择分块，首块慢时空闲名额继续补位', async () => {
  const mib = 1024 ** 2
  assert.deepEqual([100, 1024, 5120, 10240].map((n) => blockSize(n * mib) / mib), [2, 4, 8, 16])
  const gate = Promise.withResolvers()
  const started = []
  const parts = Array.from({ length: 32 }, (_, i) => i)
  const done = ordered(parts, 8, async (index) => {
    started.push(index)
    if (index === 0) await gate.promise
    return index
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(started, parts)
  gate.resolve()
  assert.deepEqual(await done, parts)
})

test('多个任务共享分片名额，同源最多 32 路，总量最多 48 路', async () => {
  const gate = Promise.withResolvers()
  const started = []
  const jobs = ['one', 'one', 'two'].flatMap((host) => {
    const limit = new AdaptiveLimit(32)
    const { signal } = new AbortController()
    return Array.from({ length: 32 }, () => withSlot('https://' + host, limit, signal, async () => {
      started.push(host)
      await gate.promise
    }))
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(started.length, 48)
  assert.equal(started.filter((host) => host === 'one').length, 32)
  gate.resolve()
  await Promise.all(jobs)
  assert.equal(started.length, 96)
})

test('存储预算不足时提前停止，估算不可用时依赖实际写入结果', async (t) => {
  const original = Object.getOwnPropertyDescriptor(navigator, 'storage')
  t.after(() => {
    if (original) Object.defineProperty(navigator, 'storage', original)
    else delete navigator.storage
  })
  const storage = { async estimate() { return { quota: 100, usage: 60 } } }
  Object.defineProperty(navigator, 'storage', { configurable: true, value: storage })
  await checkSpace(40)
  await assert.rejects(checkSpace(41), { name: 'QuotaExceededError' })
  storage.estimate = async () => { throw Error('unavailable') }
  await checkSpace(41)
})
