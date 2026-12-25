"""Run one download in a private working directory, using the project's dependencies."""

from hashlib import sha256
import json
from pathlib import Path
import re
import sys
import time
from urllib.parse import urlsplit
import xml.etree.ElementTree as ET

import imageio_ffmpeg
from yt_dlp import YoutubeDL
from yt_dlp.extractor.common import InfoExtractor
from yt_dlp.networking import Request
from yt_dlp.utils import base_url


def emit(**event):
    print(json.dumps(event), flush=True)


def check_hls(text):
    if not text.startswith('#EXTM3U'):
        raise ValueError('HLS 清单无效')
    for line in text.splitlines():
        if re.match(r'#EXT-X-(?:SESSION-)?KEY:', line.strip(), re.I):
            if not re.search(r'[:,]\s*METHOD=NONE(?:,|$)', line, re.I):
                raise ValueError('不支持加密 HLS')


class VideoDownloader(YoutubeDL):
    def urlopen(self, req):
        url = req if isinstance(req, str) else req.url
        if urlsplit(url).scheme not in ('http', 'https'):
            raise ValueError('媒体请求只允许 HTTP(S)')
        return super().urlopen(req)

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
        # Only the same single HTTP file can safely reuse a byte offset.
        marker = Path('direct')
        direct = (info.get('direct') and info.get('ext') == 'mp4'
                  and info.get('protocol') in ('http', 'https') and not info.get('requested_formats'))
        key = sha256(info['url'].encode()).digest() if direct else None
        if marker.exists() and marker.read_bytes() != key:
            Path('media.mp4.part').unlink(missing_ok=True)
            marker.unlink()
        if key:
            marker.write_bytes(key)
        return super().process_info(info)


def download(job):
    transferred = {}
    last_update = 0

    def progress(event):
        nonlocal last_update
        now = time.monotonic()
        if event['status'] != 'finished' and now - last_update < 0.2:
            return
        last_update = now
        current = event.get('downloaded_bytes') or 0
        expected = event.get('total_bytes') or event.get('total_bytes_estimate') or 0
        if event['status'] == 'finished':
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
        'continuedl': True, 'skip_unavailable_fragments': False,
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
        emit(file=Path(files[0]['filepath']).name)


if __name__ == '__main__':
    try:
        download(json.load(sys.stdin.buffer))
    except Exception as error:
        message = re.sub(r'https?://\S+', '[网址]', str(error))
        emit(error=message[:500] or '解析媒体失败')
        sys.exit(1)
