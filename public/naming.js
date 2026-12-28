const extensions = /(?:\.(?:m3u8?|mpd|mp4|m4v|webm|flv|mov|mkv|ogv|avi|mpe?g|ts|3gp|wmv))+$/i
const generic = /^(?:index|master|playlist|video|main|stream|manifest|videoplayback|player|loading|播放中|视频播放|加载中|网页视频|在线观看)[. …]*$/i
const siteSuffix = /^(?:.{0,16}(?:影视|影院|视频网站)|(?:免费|高清|超清|在线)*(?:观看|播放)|YouTube|哔哩哔哩.*)$/i
const pad = (value) => String(value).padStart(2, '0')

export function originalName(url) {
  try {
    return decodeURIComponent(new URL(url).pathname.split('/').pop()).replace(extensions, '')
  } catch {
    return ''
  }
}

function cleanTitle(value, siteName) {
  if (!value || /^(?:https?:|blob:|data:)/i.test(value.trim())) return ''
  let title = value.trim().replace(/^正在播放[：:\s]*/, '').replace(/^《([^》]+)》\s*/, '$1 ')
  // 仅移除能确认的站名、播放提示，保留副标题和原有分隔符。
  const parts = title.split(/(\s+[-–—]\s+|[|｜_])/)
  while (parts.length > 1 && (parts.at(-1).trim() === siteName || siteSuffix.test(parts.at(-1).trim()))) {
    parts.length -= 2
  }
  title = parts.join('').trim().replace(extensions, '')
  if (!title || generic.test(title) || !fileStem(title)) return ''
  if (/^\d{8,}$|^[a-f\d-]{16,}$/i.test(title)) return ''
  if (/^[a-z\d_-]{24,}={0,2}$/i.test(title) && (/\d/.test(title) || !/[-_]/.test(title))) return ''
  return title
}

export function fileStem(value) {
  const clean = value.toWellFormed()
    .replace(/[\\/:*?"<>|\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ').replace(/^[. ]+|[. ]+$/g, '').replace(extensions, '')
  // 与本地引擎共用 70 个字符、210 个 UTF-8 字节的上限，给扩展名和重名序号留出空间。
  const buffer = new Uint8Array(210)
  const { read } = new TextEncoder().encodeInto(Array.from(clean).slice(0, 70).join(''), buffer)
  const name = clean.slice(0, read).replace(/[. ]+$/, '')
  return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name) ? '_' + name : name
}

export function downloadName(item, page, template = '{title}', index = 1, now = new Date()) {
  const custom = fileStem(item.customName || '')
  if (custom) return { title: custom }

  const site = new URL(page.url || item.url).hostname.replace(/^www\./, '')
  const date = [now.getFullYear(), pad(now.getMonth() + 1), pad(now.getDate())].join('-')
  const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map(pad).join('-')
  const original = originalName(item.url)
  const videos = page.videos || []
  const matched = videos.find((video) => video.url === item.url)
  const single = videos.length === 1 ? videos[0] : null
  const candidates = [
    item.title, matched?.name, page.playerTitle,
    single && (!single.url || item.kind === 'PAGE') && single.name,
    page.ogTitle, page.heading, page.title, item.kind !== 'PAGE' && original,
  ]
  let title
  for (const text of candidates) {
    title = cleanTitle(text, page.siteName)
    if (title) break
  }
  title ||= [site, date.replaceAll('-', ''), time.replaceAll('-', '')].join('_')
  const values = {
    title, pageTitle: page.title || title, original, site, date, time, index: pad(index),
  }
  // 先拆模板再填网页数据，标题里出现的变量名只当作普通文字。
  const parts = template.trim().split('{quality}').map((part) =>
    part.replace(/\{(title|pageTitle|original|site|date|time|index)\}/g, (_, key) => values[key].slice(0, 200)),
  )
  let name = parts.join(item.height ? item.height + 'P' : '')
  if (parts.length > 1 && !item.height) {
    name = name.replace(/\[\s*\]|\(\s*\)|【\s*】/g, '').replace(/^[\s_-]+|[\s_-]+$/g, '')
  }
  return {
    title: fileStem(name) || fileStem(title) || '视频',
    qualityParts: parts.length > 1 ? parts : undefined,
  }
}

export function filename(title, ext) {
  return (fileStem(title) || '视频') + '.' + ext
}
