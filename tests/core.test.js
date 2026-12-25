import test from 'node:test'
import assert from 'node:assert/strict'
import { detect, filename, merge, engineFor, mediaTitle } from '../public/media.js'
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

test('多视频下载沿用卡片标题，单条使用网页标题', () => {
  assert.equal(mediaTitle({ url: 'https://a/demo.mp4' }, '样例', 2), 'demo.mp4')
  assert.equal(mediaTitle({ url: 'https://a/demo.mp4' }, '样例', 1), '样例')
  assert.equal(mediaTitle({ url: 'https://a/demo.mp4', title: '课程' }, '样例', 2), '课程')
  assert.equal(mediaTitle({ url: 'https://a/watch/1', kind: 'PAGE' }, '网页', 2), '网页')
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
