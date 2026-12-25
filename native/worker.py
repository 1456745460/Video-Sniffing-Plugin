"""Run one download in a private working directory, using the project's dependencies."""

from hashlib import sha256
import json
from pathlib import Path
import re
import sys
import time
from urllib.parse import parse_qsl, urlencode, urlsplit
import xml.etree.ElementTree as ET

import imageio_ffmpeg
from yt_dlp import YoutubeDL
from yt_dlp.extractor.common import InfoExtractor
from yt_dlp.networking import Request
from yt_dlp.utils import base_url

PAUSED = Path('paused')
SIGNATURE = re.compile(r'token|sig|signature|expires|exp|auth_key|hdnts|hdnea|policy|key-pair-id|'
                       r'x-amz-(signature|date|expires|credential|security-token)', re.I)


def wait_if_paused():
    while PAUSED.exists():
        time.sleep(.1)


def emit(**event):
    print(json.dumps(event), flush=True)


def check_hls(text):
    if not text.startswith('#EXTM3U'):
        raise ValueError('HLS 清单无效')
    for line in text.splitlines():
        if re.match(r'#EXT-X-(?:SESSION-)?KEY:', line.strip(), re.I):
            if not re.search(r'[:,]\s*METHOD=NONE(?:,|$)', line, re.I):
                raise ValueError('不支持加密 HLS')


def stable_url(url):
    if not url or '?' not in url:
        return url
    parts = urlsplit(url)
    params = parse_qsl(parts.query, keep_blank_values=True)
    keep = [(name, value) for name, value in params if not SIGNATURE.fullmatch(name)]
    return parts._replace(query=urlencode(keep)).geturl() if len(keep) != len(params) else url


def track_identity(track):
    # 只去掉临时签名，保留内容参数、轨道、分片顺序和字节范围。实际请求仍用新地址。
    result = dict(track)
    for key in ('url', 'fragment_base_url'):
        result[key] = stable_url(track[key])
    if track['extra_param_to_segment_url']:
        result['extra_param_to_segment_url'] = stable_url('?' + track['extra_param_to_segment_url'])[1:]
    if track['fragments']:
        result['fragments'] = [
            {key: stable_url(value) if key in ('url', 'path') else value for key, value in fragment.items()}
            for fragment in track['fragments']]
    if track['hls_media_playlist_data']:
        result['hls_media_playlist_data'] = re.sub(
            r'(?m)^[^#\s][^\r\n]*|(?<=URI=")[^"]+', lambda match: stable_url(match[0]),
            track['hls_media_playlist_data'])
    return result


def prepare_resume(tracks):
    # 分片文件名只含轨道和序号，必须先确认本次解析出的媒体仍是同一份。
    fields = ('url', 'protocol', 'format_id', 'ext', 'filesize', 'fragment_base_url',
              'extra_param_to_segment_url', 'hls_media_playlist_data', 'fragments')
    selected = [{key: track.get(key) for key in fields} for track in tracks]
    for track in selected:
        if track['fragments'] is not None:
            track['fragments'] = list(track['fragments'])
    identities = [track_identity(track) for track in selected]
    key = sha256(json.dumps(identities, sort_keys=True).encode()).digest()
    marker = Path('resume')
    legacy = Path('direct')
    previous = marker.read_bytes() if marker.exists() else None
    if previous == key:
        return
    if previous and previous == sha256(json.dumps(selected, sort_keys=True).encode()).digest():
        temp = Path('resume.tmp')
        temp.write_bytes(key)
        temp.replace(marker)
        return
    keep_mp4 = (not marker.exists() and legacy.exists() and len(tracks) == 1
                and tracks[0].get('protocol') in ('http', 'https')
                and tracks[0].get('ext') == 'mp4'
                and legacy.read_bytes() == sha256(tracks[0]['url'].encode()).digest())
    for path in Path('.').glob('media.*'):
        if not keep_mp4 or path.name != 'media.mp4.part':
            path.unlink()
    temp = Path('resume.tmp')
    temp.write_bytes(key)
    temp.replace(marker)
    legacy.unlink(missing_ok=True)


class VideoDownloader(YoutubeDL):
    http_target = None

    def urlopen(self, req):
        wait_if_paused()
        url = req if isinstance(req, str) else req.url
        if urlsplit(url).scheme not in ('http', 'https'):
            raise ValueError('媒体请求只允许 HTTP(S)')
        if self.http_target is None or isinstance(req, str):
            return super().urlopen(req)

        # 仅在直接下载 HTTP 轨道时设置 If-Range，网页与清单探测不参与续传。
        marker = Path(self.http_target + '.version')
        version = marker.read_text() if marker.exists() else ''
        if version and req.headers.get('Range'):
            req.headers['If-Range'] = version
        response = super().urlopen(req)
        current = response.headers.get('ETag', '')
        if not current or current.startswith('W/'):
            current = response.headers.get('Last-Modified', '')
        if response.status == 206 and version and current and version != current:
            response.close()
            Path(self.http_target + '.part').unlink(missing_ok=True)
            raise ValueError('视频源已变化，请重试')
        if response.status == 200 or current:
            if response.status == 200 and version != current:
                Path(self.http_target + '.part').unlink(missing_ok=True)
            temp = marker.with_suffix('.version.tmp')
            temp.write_text(current)
            temp.replace(marker)
        return response

    def manifest(self, url, headers=None):
        with self.urlopen(Request(url, headers=headers or {})) as response:
            data = response.read(16 * 1024 * 1024 + 1)
            if len(data) > 16 * 1024 * 1024:
                raise ValueError('媒体清单过大')
            return response.url, data.decode('utf-8-sig')

    def from_manifest(self, job):
        # Signed endpoints often omit the extension or send a generic MIME type.
        url, text = self.manifest(job['url'])
        extractor = InfoExtractor(self)
        if job['kind'] == 'HLS':
            check_hls(text)
            formats, _ = extractor._parse_m3u8_formats_and_subtitles(
                text, url, ext='mp4', video_id=job['id'])
            if '#EXT-X-TARGETDURATION' in text:
                for track in formats:
                    track['hls_media_playlist_data'] = text
        else:
            doc = ET.fromstring(text)
            if doc.tag.split('}')[-1] != 'MPD' or doc.get('type', 'static') != 'static':
                raise ValueError('只支持静态 DASH 点播清单')
            if doc.find('.//{*}ContentProtection') is not None:
                raise ValueError('不支持加密 DASH')
            formats = extractor._parse_mpd_formats(doc, mpd_base_url=base_url(url), mpd_url=url)
        return self.process_ie_result(dict(id=job['id'], title='media', formats=formats,
                                           webpage_url=url, extractor='generic', extractor_key='Generic'))

    def process_ie_result(self, ie_result, download=True, extra_info=None):
        if ie_result.get('_type') in ('playlist', 'multi_video', 'compat_list'):
            raise ValueError('只支持单个视频，请打开具体视频页')
        if ie_result.get('is_live') or ie_result.get('live_status') in ('is_live', 'is_upcoming'):
            raise ValueError('不支持直播')
        return super().process_ie_result(ie_result, download, extra_info)

    def process_info(self, info):
        tracks = info.get('requested_formats') or [info]
        self.track_count = len(tracks)
        for track in tracks:
            protocol = track.get('protocol')
            if track.get('has_drm') or track.get('hls_aes'):
                raise ValueError('不支持加密媒体')
            if protocol in ('m3u8', 'm3u8_native'):
                text = track.get('hls_media_playlist_data')
                if not text:
                    track['url'], text = self.manifest(track['url'], track.get('http_headers'))
                check_hls(text)
                if '#EXT-X-ENDLIST' not in text.splitlines():
                    raise ValueError('不支持直播或未结束的 HLS')
                # Hand the checked manifest to the native fragment downloader directly.
                track['hls_media_playlist_data'] = text
                track['protocol'] = 'm3u8_native'
            elif protocol not in ('http', 'https', 'http_dash_segments'):
                raise ValueError('不支持该媒体协议')
        prepare_resume(tracks)
        return super().process_info(info)

    def dl(self, name, info, subtitle=False, test=False):
        if not test and not subtitle:
            for track in info.get('requested_formats') or [info]:
                if track.get('protocol') in ('m3u8_native', 'http_dash_segments'):
                    # 强制退出可能发生在追加数据与更新 .ytdl 之间。仅重建合并文件，
                    # yt-dlp 会跳过已原子改名的 -FragN，并续传未完成的 -FragN.part。
                    target = track.get('filepath') or name
                    Path(target + '.part').unlink(missing_ok=True)
                    Path(target + '.ytdl').unlink(missing_ok=True)
            if info.get('protocol') in ('http', 'https'):
                self.http_target = name
        try:
            return super().dl(name, info, subtitle, test)
        finally:
            self.http_target = None


def download(job):
    transferred = {}
    last_update = 0

    def progress(event):
        nonlocal last_update
        wait_if_paused()
        now = time.monotonic()
        if event['status'] != 'finished' and now - last_update < 0.2:
            return
        last_update = now
        current = event.get('downloaded_bytes') or 0
        expected = event.get('total_bytes') or event.get('total_bytes_estimate') or 0
        if event['status'] == 'finished':
            current = current or expected
            expected = current
        transferred[event.get('filename')] = (current, max(current, expected) if expected else 0)
        downloaded = sum(size for size, _ in transferred.values())
        estimates = [size for _, size in transferred.values()]
        total = sum(estimates) if len(estimates) == downloader.track_count and all(estimates) else 0
        emit(state='running', bytes=downloaded, total=total, speed=int(event.get('speed') or 0))

    height = f"[height<=?{job['quality']}]" if job['quality'] else ''
    options = {
        'quiet': True, 'noprogress': True, 'no_warnings': True, 'logtostderr': True,
        'cachedir': False, 'noplaylist': True, 'dynamic_mpd': False,
        'format': f'bv{height}+ba/b{height}/bv{height}',
        'outtmpl': 'media.%(ext)s', 'ffmpeg_location': imageio_ffmpeg.get_ffmpeg_exe(),
        'continuedl': True, 'keep_fragments': True, 'skip_unavailable_fragments': False,
        'concurrent_fragment_downloads': job['threads'], 'hls_prefer_native': True,
        'progress_hooks': [progress], 'socket_timeout': 20, 'retries': 3, 'fragment_retries': 3,
    }
    if job.get('referer'):
        options['http_headers'] = {'Referer': job['referer']}
    with VideoDownloader(options) as downloader:
        if job['kind'] in ('HLS', 'DASH'):
            result = downloader.from_manifest(job)
        else:
            result = downloader.extract_info(job['url'])
        files = result.get('requested_downloads', [])
        if len(files) != 1 or not files[0].get('filepath'):
            raise ValueError('没有可保存的单个媒体文件')
        wait_if_paused()
        emit(file=Path(files[0]['filepath']).name)


if __name__ == '__main__':
    try:
        download(json.load(sys.stdin.buffer))
    except Exception as error:
        message = re.sub(r'https?://\S+', '[网址]', str(error))
        emit(error=message[:500] or '解析媒体失败')
        sys.exit(1)
