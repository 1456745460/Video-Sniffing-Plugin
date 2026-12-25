const types = {
  'application/vnd.apple.mpegurl': 'HLS',
  'application/x-mpegurl': 'HLS',
  'audio/x-mpegurl': 'HLS',
  'audio/mpegurl': 'HLS',
  'application/dash+xml': 'DASH',
  'video/mp4': 'MP4',
  'video/webm': 'WEBM',
  'video/x-flv': 'FLV',
  'video/quicktime': 'MOV',
  'video/x-matroska': 'MKV',
  'video/ogg': 'OGV',
  'video/x-msvideo': 'AVI',
  'video/mpeg': 'MPG',
}

export function videoMime(ext) {
  if (ext === 'ts') return 'video/mp2t'
  if (ext === 'm4v') return 'video/x-m4v'
  const kind = ext.toUpperCase()
  return Object.keys(types).find((mime) => types[mime] === kind) || 'application/octet-stream'
}

export function validUrl(value) {
  if (typeof value !== 'string' || value.length > 8192 || !URL.canParse(value)) return false
  const url = new URL(value)
  return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
}

export function detect(url, type = '', length = '', range = '') {
  if (!validUrl(url)) return null
  const { pathname, searchParams } = new URL(url)
  if (/^\d+-\d+$/.test(searchParams.get('range'))) return null
  const mime = (type || searchParams.get('mime') || '').split(';')[0].toLowerCase().trim()
  if (/^(image\/|text\/html|application\/json|audio\/(?!.*mpegurl))/.test(mime)) return null
  if (/\.(m4s|ts|aac|m4a|cmfv|cmfa|vtt|srt|mp3)$/i.test(pathname)) return null
  const ext = pathname.match(/\.(mp4|webm|m3u8?|mpd|flv|mov|mkv|m4v|ogv|avi|mpg)$/i)?.[1].toUpperCase()
  const kind = { M3U8: 'HLS', M3U: 'HLS', MPD: 'DASH' }[ext] || types[mime] || ext
  if (!kind) return null
  const size = ['HLS', 'DASH'].includes(kind) ? 0 : Number(range ? range.split('/')[1] : length) || 0
  return { url, kind, size }
}

export function merge(items, item, source = 'response') {
  const index = items.findIndex((row) => row.url === item.url)
  if (index < 0) {
    const first = source === 'video' ? { ...item, guessed: true } : item
    return [first, ...items].slice(0, 60)
  }
  const previous = items[index]
  if (source === 'timing' && !previous.guessed) return items
  const result = { ...previous, ...item, size: item.size || previous.size || 0 }
  // video 元素只有地址和画面信息，格式优先使用网络响应识别结果。
  if (source === 'video') result.kind = previous.kind
  else if (previous.guessed) result.guessed = false
  if (Object.keys(result).every((key) => result[key] === previous[key])) return items
  return items.with(index, result)
}

export function mediaTitle(item, pageTitle, count) {
  const name = new URL(item.url).pathname.split('/').pop()
  if (item.title || !name || name.length > 60 || count === 1 || item.kind === 'PAGE') {
    return item.title || pageTitle || '网页视频'
  }
  try {
    return decodeURIComponent(name)
  } catch {
    return name
  }
}

export function filename(title, ext) {
  const name =
    Array.from(
      title
        .replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ')
        .replace(/\s+/g, ' ')
        .replace(/^[. ]+|[. ]+$/g, ''),
    )
      .slice(0, 55)
      .join('') || 'video'
  const safe = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name) ? '_' + name : name
  return (
    safe.replace(/\.(?:m3u8?|mpd)$/i, '').replace(new RegExp('\\.' + ext + '$', 'i'), '') + '.' + ext
  )
}

export function engineFor(kind, ready, preference) {
  const enhanced = ['DASH', 'PAGE'].includes(kind)
  if (ready && preference !== 'browser' && (enhanced || kind === 'HLS' || preference === 'native'))
    return 'native'
  return enhanced ? 'blocked' : 'browser'
}
