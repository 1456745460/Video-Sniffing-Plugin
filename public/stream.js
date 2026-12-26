import { validUrl } from './media.js'

function attributes(line) {
  const fields = {}
  for (const match of line
    .slice(line.indexOf(':') + 1)
    .matchAll(/(?:^|,)\s*([\w-]+)=(?:"([^"]*)"|([^,]*))/g)) {
    fields[match[1]] = match[2] ?? match[3]
  }
  return fields
}

function byteRange(text, url, previous) {
  if (text == null) return
  const match = text.match(/^(\d+)(?:@(\d+))?$/)
  if (!match) throw Error('分片字节范围无效')
  const start = match[2] != null ? Number(match[2]) : previous?.end + 1
  const end = start + Number(match[1]) - 1
  if (!Number.isSafeInteger(end) || end < start || (match[2] == null && previous?.url !== url)) {
    throw Error('分片字节范围无效')
  }
  return { url, start, end }
}

export function parseHls(text, base, quality = 0) {
  const lines = text
    .trim()
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
  if (lines[0] !== '#EXTM3U') throw Error('未获得有效的 HLS 清单')
  const variants = []
  const audioGroups = new Map()
  const parts = []
  const files = []
  let ext = 'ts'
  let remux = false
  let pendingRange, previous
  let key = null
  let sequence = 0n
  function resolve(path) {
    if (!path || path.startsWith('#')) throw Error('清单缺少媒体地址')
    const url = new URL(path, base).href
    if (!validUrl(url)) throw Error('媒体地址无效')
    return url
  }
  // 重封装只读取已检查的资源。每个范围映射到单独的虚拟文件，避免整段下载超大单文件。
  function resource(url, range, init = false) {
    if (init && key && !key.iv) throw Error('加密初始化段缺少 IV')
    files.push({ url, range, init, key, sequence })
    if (!init) sequence++
    return String(files.length - 1)
  }
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]
    if (/^#EXT-X-(GAP|I-FRAMES-ONLY)(?:$|:)/.test(line)) {
      throw Error('清单缺少完整视频分片，请选择其他画质')
    }
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      const value = line.slice(line.indexOf(':') + 1)
      if (!/^\d{1,20}$/.test(value)) throw Error('HLS 媒体序号无效')
      sequence = BigInt(value)
    } else if (/^#EXT-X-(SESSION-)?KEY:/.test(line)) {
      const fields = attributes(line)
      if (fields.METHOD === 'NONE') {
        key = null
        lines[i] = ''
        continue
      }
      if (fields.METHOD !== 'AES-128' || (fields.KEYFORMAT && fields.KEYFORMAT !== 'identity')) {
        throw Error('不支持 SAMPLE-AES 或 DRM 加密视频')
      }
      const uri = resolve(fields.URI)
      if (line.startsWith('#EXT-X-KEY:')) {
        remux = true
        if (fields.IV != null && !/^0x[\da-f]{1,32}$/i.test(fields.IV)) throw Error('HLS IV 无效')
        key = { url: uri, iv: fields.IV }
        // 预取阶段通过 Web Crypto 处理完整分片，封装器接收明文。
        lines[i] = ''
      }
    } else if (line.startsWith('#EXT-X-MEDIA:')) {
      const fields = attributes(line)
      if (fields.TYPE !== 'AUDIO') continue
      const group = fields['GROUP-ID']
      if (!group) throw Error('音轨缺少分组信息')
      if (!audioGroups.has(group) || fields.DEFAULT === 'YES') {
        audioGroups.set(group, fields.URI ? resolve(fields.URI) : null)
      }
    } else if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const fields = attributes(line)
      variants.push({
        next: resolve(lines[++i]),
        height: Number(fields.RESOLUTION?.split('x')[1] || 0),
        bitrate: Number(fields.BANDWIDTH || 0),
        group: fields.AUDIO,
      })
    } else if (line === '#EXT-X-DISCONTINUITY') {
      remux = true
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      remux = true
      pendingRange = line.slice(line.indexOf(':') + 1)
      lines[i] = ''
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const fields = attributes(line)
      const url = resolve(fields.URI)
      const range = byteRange(fields.BYTERANGE, url)
      if (parts.length || range) remux = true
      ext = 'mp4'
      parts.push(url)
      lines[i] = '#EXT-X-MAP:URI="' + resource(url, range, true) + '"'
    } else if (!line.startsWith('#')) {
      const url = resolve(line)
      previous = byteRange(pendingRange, url, previous)
      pendingRange = undefined
      parts.push(url)
      lines[i] = resource(url, previous)
    }
  }
  if (variants.length) {
    variants.sort((a, b) => b.height - a.height || b.bitrate - a.bitrate)
    const selected = variants.find((v) => !quality || v.height <= quality) || variants.at(-1)
    if (selected.group && !audioGroups.has(selected.group)) throw Error('清单缺少指定音轨')
    return { ...selected, audio: audioGroups.get(selected.group) }
  }
  if (!lines.includes('#EXT-X-ENDLIST')) throw Error('暂不支持直播，请选择点播视频')
  if (!lines.some((s) => s.startsWith('#EXTINF:')) || parts.length <= Number(ext === 'mp4'))
    throw Error('清单中没有视频分片')
  return { parts, ext, remux, files, playlist: lines.join('\n') }
}

export function splitRanges(total, chunkSize) {
  return Array.from({ length: Math.ceil(total / chunkSize) }, (_, i) => [
    i * chunkSize,
    Math.min(total, (i + 1) * chunkSize) - 1,
  ])
}

export function checkRange(header, start, end, total, size) {
  if (header !== 'bytes ' + start + '-' + end + '/' + total || (size != null && size !== end - start + 1)) {
    throw Error('服务器返回了错误的分块范围')
  }
}

// 每块独立落盘，按索引保存文件引用。慢块只占一个工作名额。
export async function ordered(parts, threads, read, write) {
  const results = new Array(parts.length)
  let next = 0
  let stopped = false
  async function worker() {
    while (!stopped && next < parts.length) {
      const index = next++
      try {
        results[index] = await read(parts[index])
      } catch (error) {
        stopped = true
        throw error
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(threads, parts.length) }, worker))
  if (write) {
    for (const result of results) await write(result)
  }
  return results
}
