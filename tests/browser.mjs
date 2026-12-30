import { chromium } from 'playwright-core'
import { createServer } from 'node:http'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, access, mkdir, writeFile } from 'node:fs/promises'
import { basename, resolve, join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'

const ext = resolve('dist')
await access(join(ext, 'manifest.json'))
const temp = await mkdtemp(join(tmpdir(), 'streamcatch-'))
const native = process.env.TEST_NATIVE === '1' && process.platform === 'darwin'
const python = process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python'
const ffmpeg = execFileSync(
  python,
  ['-c', 'import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())'],
  { encoding: 'utf8' },
).trim()
const run = (...args) => execFileSync(ffmpeg, ['-loglevel', 'error', ...args], { cwd: temp })
run(
  '-f',
  'lavfi',
  '-i',
  'testsrc2=s=640x360:r=24:d=8',
  '-c:v',
  'libx264',
  '-preset',
  'ultrafast',
  '-g',
  '24',
  '-crf',
  '10',
  '-movflags',
  'faststart',
  'v.mp4',
)
run('-i', 'v.mp4', '-c', 'copy', '-f', 'hls', '-hls_time', '2', '-hls_list_size', '0', 'demo.m3u8')
run('-i', 'v.mp4', '-t', '1', '-s', '160x90', '-c:v', 'libvpx', 'clip.webm')
await writeFile(join(temp, 'key.bin'), randomBytes(16))
await writeFile(join(temp, 'key.info'), 'key.bin\nkey.bin\n' + randomBytes(16).toString('hex'))
const hls = ['-f', 'hls', '-hls_time', '2', '-hls_list_size', '0']
run('-i', 'v.mp4', '-c', 'copy', ...hls, '-hls_key_info_file', 'key.info', 'aes.m3u8')
if (!native) {
  run(
    '-stream_loop',
    '3',
    '-i',
    'v.mp4',
    '-c',
    'copy',
    '-f',
    'hls',
    '-hls_time',
    '1',
    '-hls_list_size',
    '0',
    '-hls_key_info_file',
    'key.info',
    'parallel.m3u8',
  )
  run('-i', 'v.mp4', '-c', 'copy', ...hls, '-hls_flags', 'single_file', 'range.m3u8')
  run(
    '-i',
    'v.mp4',
    '-c',
    'copy',
    ...hls,
    '-hls_segment_type',
    'fmp4',
    '-hls_flags',
    'single_file',
    'cmaf.m3u8',
  )
  run(
    '-f',
    'lavfi',
    '-i',
    'anullsrc=r=48000:cl=stereo',
    '-t',
    '8',
    '-c:a',
    'aac',
    ...hls,
    'sound.m3u8',
  )
}
if (native) {
  run(
    '-i',
    'v.mp4',
    '-f',
    'lavfi',
    '-i',
    'anullsrc=r=48000:cl=stereo',
    '-t',
    '8',
    '-c:v',
    'copy',
    '-c:a',
    'aac',
    '-f',
    'dash',
    'tracks.mpd',
  )
}
const video = await readFile(join(temp, 'v.mp4'))
const playlist = await readFile(join(temp, 'demo.m3u8'), 'utf8')
const parts = playlist.split('\n').filter((s) => s.endsWith('.ts'))
const ts = Buffer.concat(await Promise.all(parts.map((s) => readFile(join(temp, s)))))
let active = 0,
  peak = 0
let broken = true
let expired = false
const sample = { peak: 0, active: 0, bytes: 0, requests: 0, start: 0, end: 0 }
const encryptedRequests = new Map()
let playlistVersion = 0
const limited = { rejected: 0, retried: 0, requests: 0 }
const limitedBlock = []
const interrupted = { fail: true, ranges: [], segments: [] }
const pauseOffsets = []
const samples = []
const queueGate = Promise.withResolvers()
const queueRequests = []
const loginToken = randomBytes(12).toString('hex')
let authenticated = false
let changed = false
const replacement = Buffer.from(video)
replacement[1024] ^= 1
const nextChunk = Promise.withResolvers()
const nativeHls = []
const opaqueName = '550e8400-e29b-41d4-a716-446655440000.mp4'
const lastAudio = (await readdir(temp)).filter((path) => path.startsWith('chunk-stream1-')).sort().at(-1)
const server = createServer(async (req, res) => {
  const path = req.url.slice(1)
  if (path === 'Index.m3u8') {
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl')
    return res.end(await readFile(join(temp, 'cmaf.m3u8')))
  }
  if (path === 'member') {
    res.setHeader('Content-Type', 'text/html')
    if (req.headers.cookie !== 'test_session=' + loginToken) return res.writeHead(401).end()
    return res.end('<html><title>本地登录测试</title><video src="/member.mp4"></video></html>')
  }
  if (path === 'member.mp4') {
    if (req.headers.cookie !== 'test_session=' + loginToken) return res.writeHead(401).end()
    authenticated = true
    res.setHeader('Content-Type', 'video/mp4')
    return res.end(video)
  }
  if (path.startsWith('queue-')) {
    res.setHeader('Content-Type', 'video/mp4')
    if (!req.headers.range) return res.end(video.subarray(0, 1024))
    queueRequests.push(path)
    await queueGate.promise
    return res.end(video)
  }
  if (path === 'changed.mp4') {
    res.setHeader('Content-Type', 'video/mp4')
    if (!req.headers.range) return res.end(video)
    if (!changed) {
      res.writeHead(200, { 'Content-Length': video.length })
      res.write(video.subarray(0, 65536))
      return setTimeout(() => res.destroy(), 100)
    }
    if (req.headers.range === 'bytes=0-0') return res.end(replacement)
    const [start, end] = req.headers.range.slice(6).split('-').map(Number)
    const last = end || replacement.length - 1
    res.writeHead(206, { 'Content-Range': 'bytes ' + start + '-' + last + '/' + replacement.length })
    return res.end(replacement.subarray(start, last + 1))
  }
  if (path === 'manual.mp4') {
    res.setHeader('Content-Type', 'video/mp4')
    if (!req.headers.range) return res.end(video)
    const [start, end] = req.headers.range.slice(6).split('-').map(Number)
    if (end - start + 1 === 16384) samples.push(start)
    else if (end) pauseOffsets.push(start)
    res.writeHead(206, {
      'Content-Range': 'bytes ' + start + '-' + end + '/' + video.length,
      'Content-Length': end - start + 1,
    })
    if (start !== 2 * 1024 ** 2) return res.end(video.subarray(start, end + 1))
    const timer = setTimeout(() => res.write(video.subarray(start, start + 65536)), 500)
    nextChunk.promise.then(() => res.write(video.subarray(start + 65536, start + 131072)))
    const finish = setTimeout(() => res.end(video.subarray(start + 131072)), 5000)
    res.on('close', () => {
      clearTimeout(timer)
      clearTimeout(finish)
    })
    return
  }
  if (path === 'stream.mov') {
    res.setHeader('Content-Type', 'video/quicktime')
    if (!req.headers.range) return res.end(video)
    if (interrupted.fail) {
      res.writeHead(200, { 'Content-Length': video.length })
      res.write(video.subarray(0, 131072))
      return setTimeout(() => res.destroy(), 150)
    }
    const sampleRange = req.headers.range.match(/^bytes=(\d+)-(\d+)$/)
    if (sampleRange) {
      const start = Number(sampleRange[1])
      const end = Number(sampleRange[2])
      res.writeHead(206, { 'Content-Range': 'bytes ' + start + '-' + end + '/' + video.length })
      return res.end(video.subarray(start, end + 1))
    }
    if (req.headers.range !== 'bytes=131072-') return res.writeHead(400).end()
    res.writeHead(206, { 'Content-Range': 'bytes 131072-' + (video.length - 1) + '/' + video.length })
    return res.end(video.subarray(131072))
  }
  if (path === 'resume.m3u8') {
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl')
    return res.end(playlist.replaceAll('demo', 'resume'))
  }
  if (/^resume\d+\.ts$/.test(path)) {
    interrupted.segments.push(path)
    if (interrupted.fail && path === 'resume3.ts') return res.writeHead(404).end()
    return res.end(await readFile(join(temp, path.replace('resume', 'demo'))))
  }
  if (path === 'resume.mp4') {
    res.setHeader('Content-Type', 'video/mp4')
    if (!req.headers.range) return res.end(video)
    const [start, end] = req.headers.range.slice(6).split('-').map(Number)
    interrupted.ranges.push([start, end])
    if (interrupted.fail && start > 2 * 1024 ** 2) return res.writeHead(503).end()
    res.writeHead(206, {
      'ETag': '"v1"',
      'Content-Range': 'bytes ' + start + '-' + end + '/' + video.length,
      'Content-Length': end - start + 1,
    })
    if (interrupted.fail && start === 2 * 1024 ** 2) {
      res.write(video.subarray(start, start + 65536))
      return setTimeout(() => res.destroy(), 150)
    }
    return res.end(video.subarray(start, end + 1))
  }
  if (path === 'limited.m3u8') {
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl')
    return res.end(playlist.replaceAll('demo', 'limited'))
  }
  if (/^limited\d+\.ts$/.test(path)) {
    limited.requests++
    if (path === 'limited0.ts') {
      if (!limited.rejected) {
        limited.rejected = performance.now()
        return res.writeHead(429, { 'Retry-After': '1' }).end()
      }
      limited.retried = performance.now()
    }
    return res.end(await readFile(join(temp, path.replace('limited', 'demo'))))
  }
  if (path === 'parallel.m3u8') {
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl')
    const manifest = await readFile(join(temp, path), 'utf8')
    return res.end(manifest.replaceAll('.ts', '.ts?token=' + ++playlistVersion))
  }
  if (/^parallel\d+\.ts\?token=/.test(path)) {
    const segment = path.split('?')[0]
    encryptedRequests.set(segment, (encryptedRequests.get(segment) || 0) + 1)
    sample.start ||= performance.now()
    sample.requests++
    sample.peak = Math.max(sample.peak, ++sample.active)
    const data = await readFile(join(temp, segment))
    setTimeout(() => {
      sample.active--
      sample.bytes += data.length
      sample.end = performance.now()
      res.end(data)
    }, 150)
    return
  }
  if (path === 'cdn.m3u8') {
    if (req.headers.origin !== 'http://127.0.0.1:' + server.address().port) {
      return res.writeHead(403).end()
    }
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl')
    return res.end(playlist)
  }
  if (['origin.m3u8', 'restricted.mp4', 'session.m3u8'].includes(path)) {
    if (
      expired ||
      req.headers.referer !== 'http://' + req.headers.host + '/new' ||
      req.headers.range
    ) {
      res.writeHead(403)
      return res.end()
    }
    res.setHeader(
      'Content-Type',
      path.endsWith('mp4') ? 'video/mp4' : 'application/vnd.apple.mpegurl',
    )
    return res.end(path.endsWith('mp4') ? video : playlist)
  }
  if (path === 'separate.m3u8' || path === 'reset.m3u8') {
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl')
    if (path === 'reset.m3u8') {
      return res.end(
        playlist
          .replace('demo2.ts', 'demo0.ts')
          .replace('demo3.ts', 'demo1.ts')
          .replace('demo1.ts\n', 'demo1.ts\n#EXT-X-DISCONTINUITY\n'),
      )
    }
    return res.end(
      '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="main",NAME="Default",DEFAULT=YES,URI="sound.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,AUDIO="main"\ndemo.m3u8',
    )
  }
  if (/^((aes|range|sound)(\.m3u8|\d*\.ts)|cmaf\.(m3u8|m4s|mp4)|key\.bin)$/.test(path)) {
    const data = await readFile(join(temp, path))
    if (path.endsWith('m3u8')) res.setHeader('Content-Type', 'application/vnd.apple.mpegurl')
    if (path !== 'range.ts' && !['cmaf.m4s', 'cmaf.mp4'].includes(path)) return res.end(data)
    const range = req.headers.range?.match(/^bytes=(\d+)-(\d+)$/)
    if (!range) return res.writeHead(416).end()
    res.writeHead(206, {
      'Content-Range': 'bytes ' + range[1] + '-' + range[2] + '/' + data.length,
    })
    return res.end(data.subarray(+range[1], +range[2] + 1))
  }
  if (path === 'expired.mp4' || path === 'mislabelled.mp4') {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8')
    return res.end(path === 'expired.mp4' ? 'Access Denied' : video)
  }
  if (['v.mp4', 'rate.mp4', 'plain.mp4', opaqueName].includes(path)) {
    const match = path !== 'plain.mp4' && req.headers.range?.match(/^bytes=(\d+)-(\d+)$/)
    res.setHeader('Content-Type', 'video/mp4')
    if (!match) return res.end(video)
    const start = +match[1],
      end = +match[2]
    if (path === 'rate.mp4' && start === 0 && end && limitedBlock.length < 2) {
      limitedBlock.push(performance.now())
      if (limitedBlock.length === 1) return res.writeHead(429, { 'Retry-After': '1' }).end()
    }
    res.writeHead(206, {
      'Content-Range': 'bytes ' + start + '-' + end + '/' + video.length,
      'Content-Length': end - start + 1,
    })
    peak = Math.max(peak, ++active)
    setTimeout(() => {
      active--
      res.end(video.subarray(start, end + 1))
    }, 200)
  } else if (path === 'clip') {
    const clip = await readFile(join(temp, 'clip.webm'))
    res.setHeader('Content-Type', 'video/webm')
    if (req.headers.range === 'bytes=0-0') {
      res.writeHead(206, { 'Content-Range': 'bytes 0-0/' + clip.length })
      return res.end(clip.subarray(0, 1))
    }
    res.end(clip)
  } else if (path === 'missing.mp4') {
    res.writeHead(404, { 'Content-Type': 'text/html' })
    res.end('missing')
  } else if (path === 'broken.m3u8' && broken) {
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl')
    res.end(playlist.replace('#EXTM3U', '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="key"'))
  } else if (path === 'demo.m3u8' || path === 'broken.m3u8') {
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl')
    res.end(playlist)
  } else if (native && /^(tracks\.mpd|[a-z0-9-]+\.m4s)$/.test(path)) {
    if (path.endsWith('.m4s')) interrupted.segments.push(path)
    if (interrupted.fail && path === lastAudio) return res.writeHead(404).end()
    res.setHeader('Content-Type', path.endsWith('.mpd') ? 'application/dash+xml' : 'video/mp4')
    res.end(await readFile(join(temp, path)))
  } else if (parts.includes(path)) {
    res.setHeader('Content-Type', 'video/mp2t')
    if (native) {
      nativeHls.push(path)
      if (path === parts.at(-1)) await new Promise((resolve) => setTimeout(resolve, 1200))
    }
    res.end(await readFile(join(temp, path)))
  } else {
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.end(
      path
        ? '<title>新页面</title>'
        : '<title>色彩与运动 · 影像测试</title><video src="/v.mp4" muted autoplay></video><script>fetch("/demo.m3u8");fetch("/plain.mp4")</script>',
    )
  }
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
let context
try {
  if (native) {
    // 注册在临时测试配置中，下载也限制在该目录下。
    const hosts = join(temp, 'profile', 'NativeMessagingHosts')
    await mkdir(hosts, { recursive: true })
    const path = join(temp, 'host')
    const code = [
      '#!' + resolve(python),
      'import sys, pathlib',
      'sys.path.insert(0,' + JSON.stringify(resolve('native')) + ')',
      'import host',
      'host.DESTINATION = pathlib.Path(__file__).parent / "output"',
      'host.Host().run()',
    ]
    await writeFile(path, code.join('\n'), { mode: 0o755 })
    const name = 'com.streamcatch.engine'
    await writeFile(
      join(hosts, name + '.json'),
      JSON.stringify({
        name,
        path,
        type: 'stdio',
        description: 'StreamCatch',
        allowed_origins: ['chrome-extension://kbcmaaplfafiaofdhibkigcfppanjjad/'],
      }),
    )
  }
  // 使用 Chrome 的实际命名规则，Playwright 默认用随机 ID 替代文件名。
  const profile = join(temp, 'profile', 'Default')
  await mkdir(profile, { recursive: true })
  await writeFile(
    join(profile, 'Preferences'),
    JSON.stringify({ download: { default_directory: temp, prompt_for_download: false } }),
  )
  const launch = () => chromium.launchPersistentContext(join(temp, 'profile'), {
    executablePath: chromium.executablePath(),
    headless: true,
    acceptDownloads: true,
    downloadsPath: temp,
    args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--no-first-run'],
  })
  context = await launch()
  let worker =
    context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker', { timeout: 10000 }))
  const id = new URL(worker.url()).host
  assert.equal(id, 'kbcmaaplfafiaofdhibkigcfppanjjad')
  assert.equal(
    await worker.evaluate(() => chrome.downloads.onDeterminingFilename.hasListeners()),
    false,
    '全局文件名监听即使调用空的 suggest() 也可能覆盖其他扩展指定的下载路径',
  )
  const site = context.pages()[0]
  const cdp = await context.newCDPSession(site)
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'default' })
  const base = 'http://127.0.0.1:' + server.address().port + '/'
  await site.goto(base)
  const tabId = await worker.evaluate(async () => (await chrome.tabs.query({ active: true }))[0].id)
  async function popup() {
    const page = await context.newPage()
    page.on('pageerror', (err) => console.error(err))
    page.on('console', (msg) => {
      if (msg.type() === 'error') console.error(msg.text())
    })
    await page.setViewportSize({ width: 420, height: 600 })
    await page.goto('chrome-extension://' + id + '/index.html?tab=' + tabId)
    return page
  }
  let page = await popup()
  const waitFor = async (check) => {
    for (let n = 0; n < 120; n++) {
      if (await check()) return
      await new Promise((r) => setTimeout(r, 125))
    }
    console.log(await page.locator('body').innerText())
    console.log(await worker.evaluate(() => chrome.storage.session.get('tasks')))
    throw Error('等待超时')
  }
  await waitFor(async () => (await page.locator('[data-url]').count()) === 3)
  await site.evaluate(() => history.replaceState({ position: 4 }, '', location.href))
  await page.getByTitle('重新扫描').click()
  await waitFor(async () => (await page.locator('[data-url]').count()) === 3)
  const capture = async (name) => {
    if (process.env.CAPTURE_DIR)
      await page.locator('main').screenshot({ path: join(process.env.CAPTURE_DIR, name + '.png') })
  }
  await capture('media')
  const naming = async (template) => {
    await page.getByTitle('设置').click()
    await page.getByLabel('文件命名').selectOption({ label: template ? '自定义模板' : '智能命名' })
    if (template) {
      await page.getByLabel('文件名模板').fill(template)
      await capture('template')
    }
    await page.getByTitle('返回').click()
  }
  await naming('{index} {title} [{quality}]')
  if (native) {
    await page.getByText('本地引擎已就绪', { exact: false }).waitFor({ timeout: 5000 })
    await page.locator('[data-url$="/demo.m3u8"] [title="下载"]').click()
    const getNative = () =>
      worker.evaluate(async () => (await chrome.storage.session.get('tasks')).tasks[0])
    await waitFor(async () => (await getNative())?.bytes > 0)
    await page.getByTitle('暂停').click({ timeout: 2000 })
    await page.getByTitle('继续').waitFor({ timeout: 2000 })
    const paused = await getNative()
    assert.equal(paused.state, 'paused')
    await page.getByTitle('继续').click()
    await waitFor(async () => ['done', 'error'].includes((await getNative())?.state))
    const job = await getNative()
    assert.equal(job.id, paused.id)
    assert.deepEqual(nativeHls.toSorted(), parts.toSorted())
    assert.equal(job.engine, 'native')
    assert.equal(job.state, 'done', job.error)
    assert.equal(basename(job.filename), '01 色彩与运动 · 影像测试 [360P].mp4')
    run('-xerror', '-i', job.filename, '-f', 'null', '-')
    console.log('通过 Chrome → 本地引擎 → HLS → MP4 解码')
    await site.evaluate(() => fetch('/tracks.mpd').then((r) => r.text()))
    await page.getByText('当前页面', { exact: true }).click()
    await page.locator('[data-url$="/tracks.mpd"] [title="下载"]').click({ timeout: 3000 })
    await waitFor(async () => {
      const task = await getNative()
      return task.kind === 'DASH' && ['done', 'error'].includes(task.state)
    })
    const failed = await getNative()
    assert.equal(failed.state, 'error')
    assert.ok(interrupted.segments.includes(lastAudio))
    interrupted.fail = false
    interrupted.segments = []
    await page.getByRole('button', { name: /^继续 / }).click({ timeout: 3000 })
    await waitFor(async () => (await getNative()).state === 'done')
    const dash = await getNative()
    assert.equal(dash.id, failed.id)
    assert.deepEqual(interrupted.segments, [lastAudio])
    assert.equal(dash.state, 'done', dash.error)
    run('-xerror', '-i', dash.filename, '-map', '0:v', '-map', '0:a', '-f', 'null', '-')
    console.log('通过 Chrome → 本地引擎 → DASH 仅补缺失音频片并合并解码')
    await site.evaluate(() => fetch('/aes.m3u8').then((r) => r.text()))
    await page.getByText('当前页面', { exact: true }).click()
    await page.locator('[data-url$="/aes.m3u8"] [title="下载"]').click({ timeout: 3000 })
    await waitFor(async () => {
      const task = await getNative()
      return task.url.endsWith('aes.m3u8') && ['done', 'error'].includes(task.state)
    })
    const aes = await getNative()
    assert.equal(aes.state, 'done', aes.error)
    assert.equal(aes.engine, 'browser')
    console.log('通过 本地引擎遇到加密 HLS 自动切换浏览器')
    await context.addCookies([{ name: 'test_session', value: loginToken, url: base, httpOnly: true }])
    await site.goto(base + 'member')
    await page.getByText('当前页面', { exact: true }).click()
    await page.getByTitle('重新扫描').click()
    await page.getByText('下载网页视频').click()
    await waitFor(async () => {
      const job = await getNative()
      return job.kind === 'PAGE' && job.state === 'error'
    })
    const denied = await getNative()
    assert.match(denied.error, /登录/)
    await page.getByTitle('设置').click()
    const useCookies = page.getByLabel('使用浏览器登录状态')
    assert.equal(await useCookies.isChecked(), false)
    await useCookies.click()
    await waitFor(() => worker.evaluate(() => chrome.permissions.contains({ permissions: ['cookies'] })))
    await page.getByTitle('返回').click()
    authenticated = false
    await page.getByTitle('重试').first().click()
    await waitFor(async () => (await getNative()).state === 'done')
    assert.equal((await getNative()).id, denied.id)
    assert.ok(authenticated)
    assert.ok((await readFile((await getNative()).filename)).equals(video))
    const clean = await worker.evaluate(async (token) => {
      const data = await Promise.all([chrome.storage.session.get(), chrome.storage.local.get()])
      return !JSON.stringify(data).includes(token)
    }, loginToken)
    assert.ok(clean)
    await page.getByTitle('设置').click()
    await useCookies.click()
    await waitFor(async () => !(await worker.evaluate(() => chrome.permissions.contains({ permissions: ['cookies'] }))))
    console.log('通过 PAGE 登录授权、失败后重试、HttpOnly 会话传递、存储隔离及撤销权限')
  } else {
    const card = page.locator('[data-url$="/v.mp4"]')
    await card.getByTitle('修改文件名').click()
    await card.getByRole('textbox').fill('取消的名字')
    await capture('edit')
    await card.getByRole('textbox').press('Escape')
    assert.ok(await card.getByTitle('修改文件名').evaluate((button) => button === document.activeElement))
    await card.getByTitle('修改文件名').click()
    await card.getByRole('textbox').fill('我的视频 🎥.mp4')
    await card.getByRole('textbox').press('Enter')
    await card.getByText('我的视频 🎥', { exact: true }).waitFor({ timeout: 3000 })
    for (const [path, expected] of [
      ['v.mp4', video],
      ['demo.m3u8', ts],
      ['plain.mp4', video],
    ]) {
      await page.getByText('当前页面', { exact: true }).click()
      await page.locator('[data-url$="/' + path + '"] [title="下载"]').click({ timeout: 4000 })
      if (path === 'v.mp4') {
        await waitFor(() => peak >= 2)
        const pause = page.getByRole('button', { name: /^暂停 / })
        assert.equal((await pause.innerText()).trim(), '暂停')
        await pause.press('Space', { timeout: 1500 })
        const resume = page.getByRole('button', { name: /^继续 / })
        await resume.waitFor({ timeout: 1500 })
        assert.equal((await resume.innerText()).trim(), '继续')
        assert.ok(await resume.evaluate((button) => button === document.activeElement))
        await page.close()
        page = await popup()
        await page.getByText('下载中', { exact: true }).click()
        await page.getByTitle('继续').press('Enter', { timeout: 2500 })
      }
      const task = () =>
        worker.evaluate(
          async (path) =>
            (await chrome.storage.session.get('tasks')).tasks?.find((t) =>
              t.url.endsWith('/' + path),
            ),
          path,
        )
      await waitFor(async () => ['error', 'done'].includes((await task())?.state))
      const item = await task()
      assert.equal(item.state, 'done', item.error)
      const file = await worker.evaluate(
        async (id) => (await chrome.downloads.search({ id }))[0].filename,
        item.downloadId,
      )
      const content = await readFile(file)
      const expectedName = path === 'v.mp4' ? '我的视频 🎥.mp4'
        : '01 色彩与运动 · 影像测试 [360P].' + (path === 'demo.m3u8' ? 'ts' : 'mp4')
      assert.equal(file, join(temp, 'StreamCatch', expectedName))
      assert.ok(content.equals(expected), '文件字节不同 ' + file)
      assert.match(file, path === 'demo.m3u8' ? /\.ts$/i : /\.mp4$/i)
      run('-i', file, '-f', 'null', '-')
      console.log('通过', path, content.length, 'bytes')
    }
    console.log('并行请求峰值', peak)
    await naming('')
    const jobs = () =>
      worker.evaluate(async () => (await chrome.storage.session.get('tasks')).tasks)
    await site.evaluate(() => fetch('/broken.m3u8').then((r) => r.text()))
    await page.getByText('当前页面', { exact: true }).click()
    await page.locator('[data-url$="/broken.m3u8"] [title="下载"]').click({ timeout: 3000 })
    await page.getByText(/不支持.*(加密|SAMPLE-AES)/).waitFor({ timeout: 3000 })
    broken = false
    await page.getByTitle('重试').click({ timeout: 3000 })
    await waitFor(async () => (await jobs())[0].state === 'done')
    await page.getByText('当前页面', { exact: true }).click()
    await page.getByText('全部下载', { exact: false }).click({ timeout: 3000 })
    await waitFor(async () => (await jobs()).length === 8)
    await page.getByTitle('取消', { exact: true }).first().click({ timeout: 3000 })
    await waitFor(async () => (await jobs()).every((t) => ['done', 'cancelled'].includes(t.state)))
    assert.equal((await jobs()).filter((t) => t.state === 'cancelled').length, 1)
    console.log('通过 SAMPLE-AES 拒绝、失败重试、批量队列、取消')
    await site.evaluate(() => history.pushState({}, '', '/other'))
    await waitFor(
      async () =>
        !(await worker.evaluate(
          async (id) => (await chrome.storage.session.get('page:' + id))['page:' + id],
          tabId,
        )),
    )
    await site.goto(base + 'new')
    await page.mouse.move(0, 0)
    await page.getByText('当前页面', { exact: true }).click()
    await waitFor(async () => (await page.locator('[data-url]').count()) === 0)
    await capture('empty')
    await site.evaluate(async () => {
      await Promise.all(
        ['/missing.mp4', '/login.mp4'].map((url) => fetch(url).then((r) => r.text())),
      )
      const clip = document.createElement('video')
      document.body.append(clip)
      clip.src = '/clip'
      await new Promise((resolve, reject) => {
        clip.onloadeddata = resolve
        clip.onerror = () => reject(Error('WebM 加载失败'))
      })
    })
    await page.getByTitle('重新扫描').click()
    await page.locator('[data-url$="/clip"] .thumb img').waitFor({ timeout: 3000 })
    await page.locator('[title="重新扫描"] .spin').waitFor({ state: 'hidden' })
    assert.deepEqual(await page.locator('[data-url] .meta b').allTextContents(), ['WEBM'])
    console.log('通过 无后缀 WebM 元数据合并、补扫排除 404 和 HTML')
    await page.locator('[data-url$="/clip"] [title="下载"]').click({ timeout: 3000 })
    await waitFor(async () => {
      const task = (await jobs())[0]
      return task.url.endsWith('/clip') && ['done', 'error'].includes(task.state)
    })
    const clip = (await jobs())[0]
    assert.equal(clip.state, 'done', clip.error)
    assert.match(clip.filename, /\.webm$/i)
    assert.ok((await readFile(clip.filename)).equals(await readFile(join(temp, 'clip.webm'))))
    console.log('通过 小文件 Range 探测后保存为 WebM')
    await site.evaluate(async () => {
      const script = document.createElement('script')
      script.type = 'application/ld+json'
      script.textContent = JSON.stringify({ '@graph': [
        { '@type': 'VideoObject', contentUrl: '/clip', name: '预告' },
        { '@type': 'VideoObject', contentUrl: '/Index.m3u8', name: '正在播放《长夜微光》第12集 - XX影视' },
      ] })
      document.head.append(script)
      await fetch('/Index.m3u8')
    })
    for (const suffix of ['', ' (1)']) {
      await page.getByText('当前页面', { exact: true }).click()
      await page.getByTitle('重新扫描').click()
      const indexCard = page.locator('[data-url$="/Index.m3u8"]')
      await indexCard.getByText('长夜微光 第12集', { exact: true }).waitFor({ timeout: 3000 })
      const previous = (await jobs())[0].id
      await indexCard.getByTitle('下载', { exact: true }).click()
      await waitFor(async () => {
        const task = (await jobs())[0]
        return task.id !== previous && task.state === 'done'
      })
      const output = (await jobs())[0].filename
      assert.equal(output, join(temp, 'StreamCatch', '长夜微光 第12集' + suffix + '.mp4'))
      run('-xerror', '-i', output, '-f', 'null', '-')
    }
    console.log('通过 Index.m3u8 结构化标题、Blob 文件名及同名避让')
    await site.evaluate(async (name) => {
      const meta = document.createElement('meta')
      meta.setAttribute('property', 'og:title')
      meta.content = '自然观察 - 春天的候鸟'
      document.head.append(meta)
      await fetch('/' + name)
    }, opaqueName)
    await page.getByText('当前页面', { exact: true }).click()
    await page.getByTitle('重新扫描').click()
    const opaqueCard = page.locator('[data-url$="/' + opaqueName + '"]')
    await opaqueCard.getByText('自然观察 - 春天的候鸟', { exact: true }).waitFor({ timeout: 3000 })
    await opaqueCard.getByTitle('下载', { exact: true }).click()
    await waitFor(async () => {
      const task = (await jobs())[0]
      return task.url.endsWith(opaqueName) && task.state === 'done'
    })
    const named = (await jobs())[0].filename
    assert.equal(named, join(temp, 'StreamCatch', '自然观察 - 春天的候鸟.mp4'))
    assert.ok((await readFile(named)).equals(video))
    console.log('通过 UUID 资源按 og:title 保存并逐字节校验')
    for (const path of [
      'mislabelled.mp4',
      'origin.m3u8',
      'restricted.mp4',
      'aes.m3u8',
      'range.m3u8',
      'cmaf.m3u8',
      'reset.m3u8',
      'separate.m3u8',
      'cdn.m3u8',
    ]) {
      const origin = path === 'cdn.m3u8' ? base.replace('127.0.0.1', 'localhost') : base
      await site.evaluate(
        (url) =>
          fetch(url)
            .then((r) => r.blob())
            .then(() => true),
        origin + path,
      )
      await page.getByText('当前页面', { exact: true }).click()
      await page.locator('[data-url$="/' + path + '"] [title="下载"]').click({ timeout: 3000 })
      await waitFor(async () => {
        const task = (await jobs())[0]
        return task.url.endsWith('/' + path) && ['done', 'error'].includes(task.state)
      })
      const task = (await jobs())[0]
      assert.equal(task.state, 'done', path + ': ' + task.error)
      const file = await worker.evaluate(
        async (id) => (await chrome.downloads.search({ id }))[0].filename,
        task.downloadId,
      )
      const audio = path === 'separate.m3u8' ? ['-map', '0:a'] : []
      const info = run(
        '-xerror',
        '-i',
        file,
        '-map',
        '0:v',
        ...audio,
        '-progress',
        'pipe:1',
        '-f',
        'null',
        '-',
      )
      assert.match(info.toString(), /frame=192\b/)
      const isTs = path === 'origin.m3u8' || path === 'cdn.m3u8'
      assert.match(file, isTs ? /\.ts$/i : /\.mp4$/i)
      if (path.endsWith('.mp4')) assert.ok((await readFile(file)).equals(video))
      console.log('通过', path, '完整解码')
    }
    const scanSession = async () => {
      await site.evaluate(() => fetch('/session.m3u8').then((r) => r.text()))
      await page.getByText('当前页面', { exact: true }).click()
      await page.locator('[data-url$="/session.m3u8"]').waitFor({ timeout: 3000 })
    }
    await scanSession()
    expired = true
    await page.locator('[data-url$="/session.m3u8"] [title="下载"]').click()
    await waitFor(async () => (await jobs())[0].state === 'error')
    assert.match((await jobs())[0].error, /清单.*403/)
    expired = false
    await site.reload()
    await scanSession()
    await page.getByText('历史记录', { exact: true }).click()
    await page.getByTitle('重试').click({ timeout: 3000 })
    await waitFor(async () => ['done', 'error'].includes((await jobs())[0].state))
    assert.equal((await jobs())[0].state, 'done', (await jobs())[0].error)
    console.log('通过 403 后重新捕获同一资源，重试使用新文档')
    await page.getByTitle('设置').click()
    await page.getByLabel('并行请求上限').selectOption({ label: '4 路' })
    await page.getByTitle('返回').click()
    await site.evaluate(() => fetch('/parallel.m3u8').then((r) => r.text()))
    await page.getByText('当前页面', { exact: true }).click()
    await page.locator('[data-url$="/parallel.m3u8"] [title="下载"]').click()
    await page.locator('.task .metrics').waitFor({ timeout: 3000 })
    await capture('hls')
    const live = (await jobs())[0]
    assert.ok(live.speed > 0 && live.hls.output > 0 && live.hls.latency >= 145)
    assert.equal(live.hls.total, 32)
    const snapshot = await page.locator('.task').first().innerText()
    await page.getByTitle('暂停').click()
    await page.getByTitle('继续').waitFor({ timeout: 3000 })
    await waitFor(() => sample.active === 0)
    const warm = (await jobs())[0]
    const firstBatch = sample.requests
    await page.getByTitle('继续').click()
    await waitFor(() => sample.requests > firstBatch)
    assert.equal((await jobs())[0].id, warm.id)
    await page.getByTitle('暂停').click()
    await page.getByTitle('继续').waitFor({ timeout: 3000 })
    await waitFor(() => sample.active === 0)
    const paused = (await jobs())[0]
    assert.ok(warm.bytes > 0 && warm.progress > 0)
    assert.ok(paused.bytes >= warm.bytes && paused.progress >= warm.progress)
    const cachedSegments = async () => worker.evaluate(async (id) => {
      const root = await navigator.storage.getDirectory()
      const dir = await (await root.getDirectoryHandle('streamcatch')).getDirectoryHandle(id)
      let count = 0
      for await (const [name, file] of dir.entries()) {
        if (name.startsWith('video-') && (await file.getFile()).size) count++
      }
      return count
    }, paused.id)
    await waitFor(async () => (await cachedSegments()) === sample.requests)
    assert.ok(sample.requests < 32)
    await worker.evaluate(() => chrome.offscreen.closeDocument())
    await page.getByTitle('继续').click()
    await waitFor(async () => ['done', 'error'].includes((await jobs())[0].state))
    const parallel = (await jobs())[0]
    assert.equal(parallel.state, 'done', parallel.error)
    assert.equal(parallel.id, paused.id)
    assert.equal(encryptedRequests.size, 32)
    assert.deepEqual([...encryptedRequests.values()].filter((count) => count !== 1), [])
    const seconds = (sample.end - sample.start) / 1000
    console.log(
      'AES-128 请求数',
      sample.requests,
      '峰值',
      sample.peak,
      '下载耗时',
      seconds.toFixed(2),
      '秒，吞吐',
      (sample.bytes / 1024 ** 2 / seconds).toFixed(2),
      'MiB/s',
    )
    assert.equal(sample.peak, 4)
    assert.equal(sample.requests, 32)
    assert.match(snapshot, /并发/)
    assert.match(snapshot, /AES-128/)
    const result = await worker.evaluate(
      async (id) => (await chrome.downloads.search({ id }))[0].filename,
      parallel.downloadId,
    )
    const frames = run(
      '-xerror',
      '-i',
      result,
      '-map',
      '0:v',
      '-progress',
      'pipe:1',
      '-f',
      'null',
      '-',
    )
    assert.match(frames.toString(), /frame=768\b/)
    await site.evaluate(() => fetch('/limited.m3u8').then((r) => r.text()))
    await page.getByText('当前页面', { exact: true }).click()
    await page.locator('[data-url$="/limited.m3u8"] [title="下载"]').click()
    await waitFor(async () => (await jobs())[0].hls?.limit === 2)
    await page.getByTitle('暂停').click()
    await page.getByTitle('继续').waitFor({ timeout: 2000 })
    await new Promise((resolve) => setTimeout(resolve, 1100))
    assert.equal(limited.retried, 0)
    await page.getByTitle('继续').click()
    await waitFor(async () => ['done', 'error'].includes((await jobs())[0].state))
    const resumed = (await jobs())[0]
    assert.equal(resumed.state, 'done', resumed.error)
    assert.ok(limited.retried - limited.rejected >= 1000)
    assert.equal(limited.requests, 5)
    const saved = await worker.evaluate(
      async (id) => (await chrome.downloads.search({ id }))[0].filename,
      resumed.downloadId,
    )
    assert.ok((await readFile(saved)).equals(ts))
    console.log('通过 429 自动降至 2 路、暂停期间停止重试、恢复后按序写入')
    await site.evaluate(() => fetch('/manual.mp4').then((r) => r.blob()))
    await page.getByText('当前页面', { exact: true }).click()
    await page.locator('[data-url$="/manual.mp4"] [title="下载"]').click()
    const offset = 2 * 1024 ** 2 + 131072
    await waitFor(async () => {
      const job = (await jobs())[0]
      return job.url.endsWith('/manual.mp4') && job.bytes > 2 * 1024 ** 2
    })
    await page.getByTitle('暂停').click()
    await page.getByTitle('继续').waitFor({ timeout: 2000 })
    assert.equal((await jobs())[0].bytes, offset - 65536)
    await page.getByTitle('继续').click()
    await page.getByTitle('暂停').waitFor({ timeout: 2000 })
    await new Promise((resolve) => setTimeout(resolve, 400))
    nextChunk.resolve()
    await waitFor(async () => (await jobs())[0].bytes > offset - 65536)
    await page.getByTitle('暂停').click()
    await page.getByTitle('继续').waitFor({ timeout: 2000 })
    const manual = (await jobs())[0]
    assert.equal(manual.bytes, offset)
    await worker.evaluate(() => chrome.offscreen.closeDocument())
    await page.getByTitle('继续').click()
    await waitFor(async () => (await jobs())[0].state === 'done')
    assert.equal((await jobs())[0].id, manual.id)
    assert.deepEqual(samples, [0, offset - 16384])
    assert.equal(pauseOffsets.length, 3)
    assert.equal(pauseOffsets.at(-1), offset)
    assert.ok((await readFile((await jobs())[0].filename)).equals(video))
    console.log('通过 MP4 块内手动暂停，重建后台后从', offset, '字节继续')
    await site.evaluate(() => fetch('/rate.mp4').then((r) => r.blob()))
    await page.getByText('当前页面', { exact: true }).click()
    await page.locator('[data-url$="/rate.mp4"] [title="下载"]').click()
    await waitFor(async () => limitedBlock.length === 2 && (await jobs())[0].state === 'done')
    assert.ok(limitedBlock[1] - limitedBlock[0] >= 1000)
    assert.ok((await readFile((await jobs())[0].filename)).equals(video))
    console.log('通过 直链分块 429 遵守 Retry-After')
    await site.evaluate(() => fetch('/changed.mp4').then((r) => r.blob()))
    await page.getByText('当前页面', { exact: true }).click()
    await page.locator('[data-url$="/changed.mp4"] [title="下载"]').click()
    await waitFor(async () => (await jobs())[0].state === 'error')
    changed = true
    await page.getByTitle('重试').first().click()
    await waitFor(async () => (await jobs())[0].state === 'done')
    assert.ok((await readFile((await jobs())[0].filename)).equals(replacement))
    console.log('通过 无版本标识且长度相同的直链内容变化后重新下载')
    await page.getByTitle('设置').click()
    await page.getByLabel('同时下载任务数').selectOption('1')
    await page.getByTitle('返回').click()
    await naming('{index} {original}')
    await site.evaluate(() => Promise.all([1, 2, 3].map((n) => fetch('/queue-' + n + '.mp4'))))
    await page.getByText('当前页面', { exact: true }).click()
    for (let i = 1; i <= 3; i++) await page.locator('[data-url$="/queue-' + i + '.mp4"] input').check()
    const second = page.locator('[data-url$="/queue-2.mp4"]')
    await second.getByTitle('修改文件名').click()
    await second.getByRole('textbox').fill('自定义批量名称')
    await second.getByRole('button', { name: '确认改名' }).click()
    const names = await page.locator('[data-url*="/queue-"] strong').allTextContents()
    assert.ok(names.includes('自定义批量名称'))
    await page.getByText('下载所选', { exact: false }).click()
    const queued = async () => (await jobs()).filter((task) => task.url.includes('/queue-'))
    await waitFor(async () => queueRequests.length && (await queued()).length === 3)
    assert.equal((await queued()).filter((task) => task.state === 'queued').length, 2)
    await page.getByRole('button', { name: '全部暂停' }).click()
    await waitFor(async () => (await queued()).every((task) => task.state === 'paused'))
    assert.equal(queueRequests.length, 1)
    await page.getByRole('button', { name: '全部继续' }).click()
    await waitFor(async () => (await queued()).some((task) => task.state === 'running'))
    await page.getByTitle('设置').click()
    await page.getByLabel('同时下载任务数').selectOption('3')
    await page.getByTitle('返回').click()
    await waitFor(() => queueRequests.length === 3)
    queueGate.resolve()
    await waitFor(async () => (await queued()).every((task) => task.state === 'done'))
    assert.deepEqual((await queued()).toReversed().map((task) => basename(task.filename)),
      names.map((name) => name + '.mp4'))
    assert.equal(queueRequests.length, 3)
    console.log('通过 全部暂停、全部继续、动态调整队列并发和复用原连接')
    await site.evaluate(() => fetch('/expired.mp4').then((r) => r.text()))
    await page.getByText('当前页面', { exact: true }).click()
    await page.locator('[data-url$="/expired.mp4"] [title="下载"]').click({ timeout: 3000 })
    await waitFor(async () => {
      const task = (await jobs())[0]
      return task.url.endsWith('/expired.mp4') && ['done', 'error'].includes(task.state)
    })
    const denied = (await jobs())[0]
    assert.equal(denied.state, 'error', denied.filename)
    assert.match(denied.error, /文本/)
    assert.equal(denied.downloadId, undefined)
    console.log('通过 拦截返回 HTTP 200 的纯文本错误')
    await page.getByText('历史记录', { exact: true }).click()
    await page.getByText('已完成', { exact: true }).first().waitFor({ timeout: 3000 })
    await capture('history')
    await page.getByTitle('设置').click()
    await page.getByLabel('外观').selectOption('dark')
    await capture('settings')
    await page.getByTitle('返回').click()
    await page.getByText('历史记录', { exact: true }).click()
    await page.getByText('清空记录').click()
    await waitFor(async () => !(await jobs()).length)
    for (const path of ['resume.mp4', 'resume.m3u8', 'stream.mov']) {
      await site.evaluate((path) => fetch('/' + path).then((r) => r.blob()), path)
      await page.getByText('当前页面', { exact: true }).click()
      await page.locator('[data-url$="/' + path + '"] [title="下载"]').click()
      await waitFor(async () => {
        const job = (await jobs())[0]
        return job?.url.endsWith('/' + path) && job.state === 'error'
      })
    }
    const failed = await jobs()
    assert.equal(failed.length, 3)
    assert.equal(failed.find((task) => task.kind === 'MOV').bytes, 131072)
    assert.equal(failed.find((task) => task.kind === 'MP4').bytes, 2 * 1024 ** 2 + 65536)
    assert.deepEqual(interrupted.ranges.at(-1), [2 * 1024 ** 2 + 65536, video.length - 1])
    await context.close()
    interrupted.fail = false
    interrupted.ranges = []
    interrupted.segments = []
    context = await launch()
    page = await popup()
    worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker')
    const restarted = await context.newCDPSession(page)
    await restarted.send('Browser.setDownloadBehavior', { behavior: 'default' })
    await page.getByText('历史记录', { exact: true }).click()
    await page.getByRole('button', { name: '重试全部失败' }).click({ timeout: 3000 })
    for (const task of failed) {
      const current = async () => (await jobs()).find((t) => t.id === task.id)
      await waitFor(async () => (await current())?.state === 'done')
      const expected = task.kind === 'HLS' ? ts : video
      assert.ok((await readFile((await current()).filename)).equals(expected))
    }
    assert.deepEqual(interrupted.ranges, [[0, 0], [2 * 1024 ** 2 + 65536, video.length - 1]])
    assert.deepEqual(interrupted.segments, ['resume3.ts'])
    assert.deepEqual(await worker.evaluate(async () => {
      const root = await navigator.storage.getDirectory()
      const folder = await root.getDirectoryHandle('streamcatch')
      return Array.fromAsync(folder.keys())
    }), [])
    console.log('通过断网、重启浏览器、仅续传缺失字节和 HLS 分片、成品逐字节校验及缓存清理')
  }
} finally {
  queueGate.resolve()
  await context?.close()
  server.close()
  await rm(temp, { recursive: true, force: true })
}
