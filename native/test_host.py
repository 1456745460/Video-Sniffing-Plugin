import json
import os
from pathlib import Path
import queue
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch
from uuid import uuid4

import imageio_ffmpeg


NATIVE = Path(__file__).resolve().parent


class MediaServer(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        self.server.urls.append(self.path)
        if self.path == '/rotating.m3u8':
            version = self.server.urls.count(self.path)
            body = self.server.vod.replace('.ts', f'.ts?token={version}').encode()
            self.send_response(200)
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            return self.wfile.write(body)
        if '.ts?token=' in self.path:
            time.sleep(.3)
        if self.path.split('?')[0] == self.server.unavailable:
            return self.send_error(404)
        if self.path == '/single-use' and self.server.urls.count(self.path) > 1:
            return self.send_error(403)
        if self.path.endswith('?wait'):
            self.server.release.wait(timeout=15)
        if self.path not in ('/slow.mp4', '/whole.webm'):
            try:
                return super().do_GET()
            except (BrokenPipeError, ConnectionResetError):
                # Metadata probes may close the connection before consuming the body.
                return
        webm = self.path == '/whole.webm'
        data = self.server.webm if webm else self.server.video
        offset = int(self.headers.get('Range', 'bytes=0-')[6:].split('-')[0])
        if self.headers.get('If-Range') not in (None, self.server.etag):
            self.server.changed = True
            offset = 0
        if offset:
            self.server.offsets.append(offset)
            self.send_response(206)
            self.send_header('Content-Range', f'bytes {offset}-{len(data)-1}/{len(data)}')
        else:
            self.send_response(200)
        self.send_header('Content-Type', 'video/webm' if webm else 'video/mp4')
        self.send_header('ETag', self.server.etag)
        self.send_header('Content-Length', str(len(data) - offset))
        self.end_headers()
        try:
            for start in range(offset, len(data), 16384):
                self.wfile.write(data[start:start + 16384])
                time.sleep(.035)
        except (BrokenPipeError, ConnectionResetError):
            pass


class HostTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        fixture = tempfile.TemporaryDirectory()
        cls.addClassCleanup(fixture.cleanup)
        root = Path(fixture.name)
        cls.ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
        subprocess.run([cls.ffmpeg, '-v', 'error', '-f', 'lavfi', '-i',
                        'testsrc2=size=480x270:rate=24', '-t', '6', '-an', '-c:v',
                        'libx264', '-preset', 'ultrafast', '-g', '24', 'clip.mp4'],
                       cwd=root, check=True)
        subprocess.run([cls.ffmpeg, '-v', 'error', '-i', 'clip.mp4', '-c', 'copy',
                        '-hls_time', '1', '-hls_list_size', '0', '-f', 'hls', 'vod',
                        '-c', 'copy', '-f', 'dash', 'dash'], cwd=root, check=True)
        vod = (root / 'vod').read_text()
        fragments = [line for line in vod.splitlines() if line.endswith('.ts')]
        (root / 'single-use').write_text(vod)
        (root / 'delayed').write_text(vod.replace(fragments[-1], fragments[-1] + '?wait'))
        (root / 'broken').write_text(vod.replace(fragments[-1], 'missing.ts'))
        (root / 'live').write_text(vod.replace('#EXT-X-ENDLIST', ''))
        (root / 'locked').write_text(vod.replace('#EXTM3U',
            '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"'))
        (root / 'variants').write_text(
            '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=700000,RESOLUTION=480x270\nvod\n'
            '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080\nhigh\n')
        (root / 'protected').write_text('<MPD><Period><ContentProtection/></Period></MPD>')
        (root / 'split').write_text(
            '<MPD mediaPresentationDuration="PT6S"><Period>'
            '<AdaptationSet mimeType="video/mp4"><Representation id="v" codecs="avc1.42e01e">'
            '<BaseURL>clip.mp4</BaseURL></Representation></AdaptationSet>'
            '<AdaptationSet mimeType="audio/mp4"><Representation id="a" codecs="mp4a.40.2">'
            '<BaseURL>missing.m4a</BaseURL></Representation></AdaptationSet></Period></MPD>')
        (root / 'page.html').write_text('<html><video src="clip.mp4"></video></html>')
        (root / 'slow.html').write_text('<html><video src="slow.mp4"></video></html>')
        (root / 'list.html').write_text('<html><video src="clip.mp4"></video>'
                                        '<video src="slow.mp4"></video></html>')
        cls.server = ThreadingHTTPServer(('127.0.0.1', 0),
            lambda *args: MediaServer(*args, directory=root))
        cls.server.video = (root / 'clip.mp4').read_bytes()
        subprocess.run([cls.ffmpeg, '-v', 'error', '-i', 'clip.mp4', '-c:v', 'libvpx',
                        '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '1M', 'clip.webm'],
                       cwd=root, check=True)
        cls.server.webm = (root / 'clip.webm').read_bytes()
        cls.server.vod = vod
        cls.server.etag = '"original"'
        cls.server.changed = False
        cls.server.unavailable = None
        cls.last_segment = '/' + fragments[-1]
        cls.last_dash = '/' + sorted(root.glob('chunk-*.m4s'))[-1].name
        cls.server.release = threading.Event()
        cls.first_fragment = (root / fragments[0]).read_bytes()
        cls.server.urls = []
        cls.server.offsets = []
        cls.base = f'http://127.0.0.1:{cls.server.server_port}/'
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        cls.addClassCleanup(cls.server.server_close)
        cls.addClassCleanup(cls.server.shutdown)

    def setUp(self):
        self.assertTrue((NATIVE / 'host.py').exists(), '缺少本机消息入口 host.py')
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name) / 'Downloads' / 'StreamCatch'
        self.host = subprocess.Popen([sys.executable, '-I', NATIVE / 'host.py'],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            env=dict(os.environ, HOME=temp.name, USERPROFILE=temp.name))
        self.addCleanup(self.stop_host)
        self.messages = queue.Queue()
        threading.Thread(target=self.read_messages, daemon=True).start()

    def stop_host(self):
        self.host.stdin.close()
        self.assertEqual(self.host.wait(timeout=10), 0)
        self.host.stdout.close()

    def read_messages(self):
        while header := self.host.stdout.read(4):
            length, = struct.unpack('=I', header)
            self.messages.put(json.loads(self.host.stdout.read(length)))
        self.messages.put(None)

    def send(self, **request):
        data = json.dumps(request).encode()
        self.host.stdin.write(struct.pack('=I', len(data)) + data)
        self.host.stdin.flush()

    def receive(self):
        message = self.messages.get(timeout=30)
        self.assertIsNotNone(message, '本地进程意外退出')
        return message

    def job(self, path, kind='MP4'):
        return dict(action='start', id=str(uuid4()), url=self.base + path,
                    title='../危险:片名?%(id)s', kind=kind, threads=4, quality=0,
                    referer=self.base)

    def terminal(self, job, state):
        while True:
            result = self.receive()
            self.assertEqual(result['id'], job['id'])
            if result['state'] != 'running':
                self.assertEqual(result['state'], state, result)
                return result
            self.assertTrue({'bytes', 'speed', 'total'} <= result.keys())

    def test_ping_and_reject_malformed_requests_without_losing_port(self):
        for invalid in [dict(id='../bad'), dict(url='file:///etc/hosts'),
                        dict(referer='https://localhost/\r\nCookie: bad'),
                        dict(quality='0;ls'), dict(threads=100), dict(action='exec')]:
            job = self.job('clip.mp4') | invalid
            self.send(**job)
            self.assertEqual(self.receive()['state'], 'error')
        self.send(action='ping')
        self.assertEqual(self.receive()['state'], 'ready')

    def test_direct_and_page_preserve_bytes_and_prevent_overwrite(self):
        paths = set()
        for path, kind in [('clip.mp4', 'MP4'), ('page.html', 'PAGE')]:
            job = self.job(path, kind)
            self.send(**job)
            output = Path(self.terminal(job, 'done')['filename'])
            self.assertEqual(output.parent.resolve(), self.folder.resolve())
            self.assertEqual(output.read_bytes(), self.server.video)
            self.assertNotRegex(output.name, r'[?:\\/]')
            paths.add(output)
        self.assertEqual(len(paths), 2)

    def test_extensionless_hls_and_dash_produce_playable_video(self):
        for path, kind in [('variants', 'HLS'), ('dash', 'DASH')]:
            with self.subTest(kind=kind):
                job = self.job(path, kind) | dict(quality=720)
                self.send(**job)
                output = self.terminal(job, 'done')['filename']
                self.assertNotIn('/high', self.server.urls)
                self.assertEqual(Path(output).read_bytes()[4:8], b'ftyp')
                subprocess.run([self.ffmpeg, '-v', 'error', '-xerror', '-i', output,
                                '-map', '0:v', '-f', 'null', '-'], check=True)

    def test_quality_diagnostic_on_native_port(self):
        job = self.job('variants', 'HLS') | dict(quality=144)
        self.send(**job)
        error = self.terminal(job, 'error')['error']
        self.assertRegex(error, '144p.*270p')
        self.assertNotIn('--list-formats', error)

    def test_failure_live_playlist_and_encryption(self):
        for path, kind in [('missing.mp4', 'MP4'), ('locked', 'HLS'),
                           ('protected', 'DASH'), ('live', 'HLS'), ('list.html', 'PAGE')]:
            job = self.job(path, kind)
            self.send(**job)
            self.assertTrue(self.terminal(job, 'error')['error'])
        self.assertNotIn('/key.bin', self.server.urls)
        self.assertFalse(list(self.folder.glob('*.mp4')))

    def test_single_use_media_playlist(self):
        job = self.job('single-use', 'HLS')
        self.send(**job)
        self.terminal(job, 'done')
        self.assertEqual(self.server.urls.count('/single-use'), 1)

    def test_unknown_total_when_second_track_has_not_started(self):
        self.send(**self.job('split', 'DASH'))
        events = []
        while (event := self.receive())['state'] == 'running':
            events.append(event)
        self.assertEqual(event['state'], 'error', event)
        self.assertIn('/missing.m4a', self.server.urls, event)
        self.assertEqual(events[-1]['bytes'], len(self.server.video))
        self.assertEqual(events[-1]['total'], 0)

    def test_manual_pause_keeps_signed_playlist_and_worker(self):
        job = self.job('rotating.m3u8', 'HLS')
        before = len(self.server.urls)
        self.send(**job)
        folder = self.folder / ('.' + job['id'])
        deadline = time.monotonic() + 10
        while not any(folder.glob('*.part-Frag[0-9]')):
            self.assertLess(time.monotonic(), deadline)
            time.sleep(.01)
        self.send(action='pause', id=job['id'])
        self.terminal(job, 'paused')
        time.sleep(.5)
        self.assertTrue(self.messages.empty())
        self.send(**job, resume=True)
        output = self.terminal(job, 'done')['filename']
        requests = self.server.urls[before:]
        self.assertEqual(requests.count('/rotating.m3u8'), 1, requests)
        self.assertEqual(sum('.ts?' in url for url in requests), 6, requests)
        subprocess.run([self.ffmpeg, '-v', 'error', '-xerror', '-i', output,
                        '-map', '0:v', '-f', 'null', '-'], check=True)

    def test_manual_pause_keeps_http_response(self):
        for path, kind in [('slow.html', 'PAGE'), ('slow.mp4', 'MP4'), ('whole.webm', 'WEBM')]:
            with self.subTest(kind=kind):
                job = self.job(path, kind)
                self.send(**job)
                while True:
                    event = self.receive()
                    self.assertEqual(event['state'], 'running', event)
                    if event['bytes'] > 65536:
                        break
                self.send(action='pause', id=job['id'])
                self.terminal(job, 'paused')
                before = len(self.server.urls)
                time.sleep(.3)
                self.send(**job, resume=True)
                output = Path(self.terminal(job, 'done')['filename'])
                expected = self.server.webm if kind == 'WEBM' else self.server.video
                self.assertEqual(output.read_bytes(), expected)
                self.assertEqual(self.server.urls[before:], [])

    def test_fragment_pause_and_restart_with_stale_index(self):
        self.addCleanup(self.server.release.set)
        job = self.job('delayed', 'HLS')
        folder = self.folder / ('.' + job['id'])
        self.send(**job)
        self.assertEqual(self.receive()['state'], 'running')
        part = folder / 'media.mp4.part'
        deadline = time.monotonic() + 10
        while not part.exists() or not part.stat().st_size:
            self.assertLess(time.monotonic(), deadline)
            time.sleep(.02)
        self.send(action='pause', id=job['id'])
        self.terminal(job, 'paused')
        cached = [path.name for path in folder.glob('*.part-Frag*') if path.suffix != '.part']
        self.assertTrue(cached)
        before = len(self.server.urls)
        self.server.release.set()
        # Reproduce a previous process dying between the append and the index update.
        folder.mkdir(exist_ok=True)
        part.write_bytes(self.first_fragment)
        (folder / 'media.mp4.ytdl').write_text('{"downloader":{"current_fragment":{"index":0}}}')
        self.send(**job)
        output = self.terminal(job, 'done')['filename']
        requests = [p for p in self.server.urls[before:] if '.ts' in p]
        self.assertLessEqual(len(requests), 6 - len(cached))
        decoded = subprocess.check_output([self.ffmpeg, '-v', 'error', '-xerror', '-i', output,
            '-map', '0:v', '-fps_mode', 'passthrough', '-f', 'framecrc', '-'])
        self.assertEqual(len([line for line in decoded.splitlines() if not line.startswith(b'#')]), 144)

    def test_fragment_failure_reuses_completed_segments(self):
        for path, kind, missing in [('vod', 'HLS', self.last_segment),
                                    ('rotating.m3u8', 'HLS', self.last_segment),
                                    ('dash', 'DASH', self.last_dash)]:
            with self.subTest(kind=kind):
                job = self.job(path, kind)
                self.server.unavailable = missing
                try:
                    self.send(**job)
                    self.assertTrue(self.terminal(job, 'error')['partial'])
                finally:
                    self.server.unavailable = None
                before = len(self.server.urls)
                self.send(**job)
                output = self.terminal(job, 'done')['filename']
                requested = [url.split('?')[0] for url in self.server.urls[before:]]
                self.assertCountEqual(requested, ['/' + path, missing])
                self.assertFalse((self.folder / ('.' + job['id'])).exists())
                decoded = subprocess.check_output([self.ffmpeg, '-v', 'error', '-xerror', '-i', output,
                    '-map', '0:v', '-fps_mode', 'passthrough', '-f', 'framecrc', '-'])
                self.assertEqual(sum(not line.startswith(b'#') for line in decoded.splitlines()), 144)

    def test_failure_after_fragment_resets_changed_source(self):
        job = self.job('broken', 'HLS')
        self.send(**job)
        self.terminal(job, 'error')
        self.assertTrue((self.folder / ('.' + job['id'])).exists())
        self.send(**(job | dict(url=self.base + 'clip.mp4', kind='MP4')))
        output = self.terminal(job, 'done')['filename']
        self.assertEqual(Path(output).read_bytes(), self.server.video)

    def test_page_and_changed_direct_resume(self):
        for path, kind in [('slow.html', 'PAGE'), ('slow.mp4', 'MP4')]:
            with self.subTest(kind=kind):
                job = self.job(path, kind)
                self.send(**job)
                part = self.folder / ('.' + job['id']) / 'media.mp4.part'
                while True:
                    event = self.receive()
                    self.assertEqual(event['state'], 'running', event)
                    if part.exists() and part.stat().st_size:
                        break
                self.send(action='pause', id=job['id'])
                self.terminal(job, 'paused')
                self.server.offsets.clear()
                original = self.server.video
                if kind == 'MP4':
                    self.server.video = b'changed' + original[7:]
                    self.server.etag = '"changed"'
                try:
                    self.send(**job)
                    output = Path(self.terminal(job, 'done')['filename'])
                    self.assertEqual(output.read_bytes(), self.server.video)
                    if kind == 'MP4':
                        self.assertTrue(self.server.changed)
                    else:
                        self.assertTrue(self.server.offsets)
                finally:
                    self.server.video = original
                    self.server.etag = '"original"'

    def test_concurrent_pause_cancel_and_range_resume(self):
        first, second = self.job('slow.mp4'), self.job('slow.mp4')
        self.send(**first)
        self.send(**second)
        active = set()
        while len(active) < 2:
            event = self.receive()
            self.assertEqual(event['state'], 'running', event)
            # yt-dlp may still have the first chunks in its Python write buffer.
            parts = (self.folder / ('.' + event['id'])).glob('*.part')
            if event['bytes'] and any(part.stat().st_size > 0 for part in parts):
                active.add(event['id'])
        self.send(action='pause', id=first['id'])
        self.send(action='cancel', id=second['id'])
        states = {}
        while len(states) < 2:
            event = self.receive()
            if event['state'] != 'running':
                states[event['id']] = event['state']
        self.assertEqual(states, {first['id']: 'paused', second['id']: 'cancelled'})
        self.assertFalse((self.folder / ('.' + second['id'])).exists())
        self.send(**first)
        output = Path(self.terminal(first, 'done')['filename'])
        self.assertTrue(self.server.offsets)
        self.assertEqual(output.read_bytes(), self.server.video)


class FormatTests(unittest.TestCase):
    def test_chrome_path_without_nvm(self):
        from worker import page_runtimes
        with tempfile.TemporaryDirectory() as temp, patch.object(Path, 'home', return_value=Path(temp)), \
                patch('worker.shutil.which', return_value=None):
            versions = Path(temp) / '.nvm' / 'versions' / 'node'
            for version in ('v9.1.0', 'v24.1.0', 'v24.14.0'):
                node = versions / version / 'bin' / ('node.exe' if sys.platform == 'win32' else 'node')
                node.parent.mkdir(parents=True)
                node.touch(mode=0o755)
            self.assertEqual(page_runtimes()['node']['path'], str(node))

    def test_video_selection(self):
        from worker import VideoDownloader
        video = dict(url='https://example.org/clip.mp4', format_id='clip',
                     height=720, vcodec='avc1', acodec='aac', ext='mp4', protocol='https')
        audio = video | dict(format_id='audio', height=None, vcodec='none', ext='m4a')
        images = video | dict(format_id='sb', acodec='none', vcodec='none', ext='mhtml')
        with VideoDownloader({'quiet': True, 'no_warnings': True}) as engine:
            choose = engine.video_selector(720)
            selected = engine._select_formats([images, video, video | dict(height=1080)], choose)
            self.assertEqual(selected[0]['height'], 720)
            merged = engine._select_formats([audio, video | dict(acodec='none')], choose)
            self.assertEqual(len(merged[0]['requested_formats']), 2)
            self.assertEqual(engine._select_formats([video | dict(height=None)], choose)[0]['format_id'], 'clip')
            with self.assertRaisesRegex(ValueError, '480p.*720p'):
                engine._select_formats([audio, video], engine.video_selector(480))
            with self.assertRaisesRegex(ValueError, '预览图'):
                engine._select_formats([images], choose)
            with self.assertRaisesRegex(ValueError, '音频'):
                engine._select_formats([audio, images], choose)
            engine.report_warning('No supported JavaScript runtime could be found.')
            with self.assertRaisesRegex(ValueError, 'Node.js'):
                engine._select_formats([images], choose)


class SessionTests(unittest.TestCase):
    def test_cookie_scope_and_expiry(self):
        from worker import apply_session
        from yt_dlp.cookies import YoutubeDLCookieJar
        jar = YoutubeDLCookieJar()
        cookie = dict(name='fixture', value='test', hostOnly=True, secure=True,
                      path='/members', domain='video.example.org')
        url = 'https://video.example.org/members/watch'
        apply_session(jar, url, [cookie, cookie | dict(name='expired', expirationDate=1),
                                 cookie | dict(name='unrelated', domain='other.example.org')])
        self.assertEqual(jar.get_cookie_header(url), 'fixture=test')
        for other in ['http://video.example.org/members/watch', 'https://video.example.org/membership',
                      'https://cdn.video.example.org/members/watch', 'https://other.example.org/members/watch']:
            self.assertIsNone(jar.get_cookie_header(other))
        apply_session(jar, url, [cookie | dict(domain='.example.org', hostOnly=False)])
        self.assertEqual(jar.get_cookie_header('https://cdn.example.org/members/clip'), 'fixture=test')
        self.assertIsNone(jar.get_cookie_header('https://example.org.invalid/members/clip'))

    def test_login_error_messages_and_redaction(self):
        from worker import error_message
        error = ValueError('\x1b[0;31mERROR: Q: Sign in to confirm you’re not a bot. Use --cookies')
        self.assertIn('使用浏览器登录状态', error_message(error, []))
        cookies = [dict(value='test-session-value')]
        self.assertIn('仍要求验证', error_message(error, cookies))
        result = error_message(ValueError('\x1b[0;31mERROR: test-session-value https://example.org/'), cookies)
        self.assertEqual(result, '[已隐藏] [网址]')


class RegistrationTests(unittest.TestCase):
    def test_reject_non_media_output(self):
        import host
        with tempfile.TemporaryDirectory() as temp, patch.object(host, 'DESTINATION', Path(temp)):
            folder = Path(temp) / 'job'
            folder.mkdir()
            (folder / 'media.cmd').write_bytes(b'content')
            with self.assertRaises(ValueError):
                host.publish(folder, 'media.cmd', 'video')

    def test_windows_stdio_mode(self):
        import host
        import runpy
        from types import SimpleNamespace
        modes = {}
        registry = SimpleNamespace(setmode=modes.__setitem__)
        with patch.dict(sys.modules, msvcrt=registry), patch.object(sys, 'platform', 'win32'), \
                patch.object(os, 'O_BINARY', 32768, create=True), \
                open(os.devnull, 'r') as source, open(os.devnull, 'w') as target, \
                patch.object(sys, 'stdin', source), patch.object(sys, 'stdout', target):
            runpy.run_path(host.__file__, run_name='__main__')
            self.assertEqual(modes, {source.fileno(): 32768, target.fileno(): 32768})

    def test_register_and_remove_in_temporary_home(self):
        self.assertTrue((NATIVE / 'install.py').exists(), '缺少注册入口 install.py')
        import install
        from types import SimpleNamespace
        keys = {}
        registry = SimpleNamespace(HKEY_CURRENT_USER='HKCU', REG_SZ=1,
            SetValue=lambda root, key, kind, val: keys.update({(root, key): val}),
            DeleteKey=lambda root, key: keys.pop((root, key)))
        key = ('HKCU', r'Software\Google\Chrome\NativeMessagingHosts\com.streamcatch.engine')
        with tempfile.TemporaryDirectory() as temp, patch.dict(sys.modules, winreg=registry):
            for platform in ['win32', 'darwin']:
                manifest = install.register(Path(temp), platform, uninstall=False)
                entry = json.loads(manifest.read_text(encoding='utf-8'))
                self.assertEqual(entry['allowed_origins'],
                    ['chrome-extension://kbcmaaplfafiaofdhibkigcfppanjjad/'])
                self.assertTrue(Path(entry['path']).is_file())
                if platform == 'win32':
                    self.assertEqual(keys[key], str(manifest))
                    self.assertEqual(Path(entry['path']).suffix, '.cmd')
                else:
                    self.assertEqual(manifest.parent, Path(temp) /
                        'Library/Application Support/Google/Chrome/NativeMessagingHosts')
                    self.assertTrue(os.access(entry['path'], os.X_OK))
                install.register(Path(temp), platform, uninstall=True)
                self.assertFalse(manifest.exists())
                self.assertFalse(keys)
