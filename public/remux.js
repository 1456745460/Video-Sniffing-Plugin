import {
  BlobSource,
  Conversion,
  CustomPathedSource,
  HLS_FORMATS,
  Input,
  Mp4OutputFormat,
  Output,
  StreamTarget,
} from './mediabunny.mjs'

// 仅向封装器提供已按画质选定的视频和默认音轨，避免请求其他档位。
const master = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Default",DEFAULT=YES,URI="audio/list.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="audio"',
  'video/list.m3u8',
].join('\n')

export async function remux(tracks, pipeline, writer, wait, progress) {
  const root = tracks.audio ? 'master.m3u8' : 'video/list.m3u8'
  const source = new CustomPathedSource(root, async ({ path }) => {
    if (path === 'master.m3u8') return new BlobSource(new Blob([master]))
    const [track, name] = path.split('/')
    const list = tracks[track]
    if (name === 'list.m3u8') return new BlobSource(new Blob([list.playlist]))
    const file = list.files[name]
    if (!file) throw Error('清单引用了未知资源')
    return new BlobSource(await pipeline.get(file))
  })
  const input = new Input({
    source,
    formats: HLS_FORMATS,
    formatOptions: { hls: { offsetTimestampsByDateTime: false } },
  })
  let position = 0
  const target = new StreamTarget(
    new WritableStream({
      async write(chunk) {
        await wait()
        await writer.write(chunk)
        position = Math.max(position, chunk.position + chunk.data.byteLength)
        progress(position)
      },
    }),
    { chunked: true, chunkSize: 1024 * 1024 },
  )
  const output = new Output({ target, format: new Mp4OutputFormat({ fastStart: false }) })
  try {
    const conversion = await Conversion.init({
      input,
      output,
      tracks: 'primary',
      copy: { mode: 'forced', shiftTolerance: Infinity },
      showWarnings: false,
    })
    const hasAudio = conversion.utilizedTracks.some((track) => track.isAudioTrack())
    const hasVideo = conversion.utilizedTracks.some((track) => track.isVideoTrack())
    if (
      !conversion.isValid ||
      conversion.discardedTracks.length ||
      (tracks.audio && (!hasAudio || !hasVideo))
    ) {
      throw Error('音视频轨道无法完整封装为 MP4，请使用本地引擎')
    }
    conversion.onProgress = (value) => {
      progress(position, value)
    }
    await conversion.execute()
    progress(position, 1)
  } finally {
    input.dispose()
  }
}
