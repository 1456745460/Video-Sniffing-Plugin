"""Chrome Native Messaging host. Only this process writes to the Chrome port."""

import json
import os
from pathlib import Path
import re
import shutil
import signal
import struct
import subprocess
import sys
import threading
from urllib.parse import urlsplit


DESTINATION = Path.home() / 'Downloads' / 'StreamCatch'
WORKER = Path(__file__).with_name('worker.py')
FRAME = struct.Struct('=I')
UUID = re.compile('[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}')
VIDEO_OUTPUT = re.compile(r'media\.(mp4|m4v|mov|webm|mkv|flv|ogv|avi|mpg|mpeg|ts|3gp|wmv)', re.I)


def send(**event):
    payload = json.dumps(event).encode('utf-8')
    sys.stdout.buffer.write(FRAME.pack(len(payload)) + payload)
    sys.stdout.buffer.flush()


def valid_url(value):
    if not isinstance(value, str) or len(value) > 32768 or re.search(r'[\s\x00-\x1f\x7f]', value):
        return False
    url = urlsplit(value)
    return url.scheme in ('http', 'https') and url.hostname and url.username is None


def validate(request):
    if not valid_url(request.get('url')):
        raise ValueError('只接受 HTTP(S) 媒体地址')
    if request.get('referer') and not valid_url(request['referer']):
        raise ValueError('来源网址无效')
    if not isinstance(request.get('title', ''), str) or not isinstance(request.get('kind'), str):
        raise ValueError('媒体信息无效')
    for name, minimum, maximum in [('quality', 0, 16384), ('threads', 4, 32)]:
        value = request.get(name)
        if type(value) is not int or not minimum <= value <= maximum:
            raise ValueError(f'{name} 参数无效')


def publish(folder, basename, title):
    if not VIDEO_OUTPUT.fullmatch(basename):
        raise ValueError('未生成视频文件')
    source = folder / basename
    if source.is_symlink() or not source.is_file() or not source.stat().st_size:
        raise ValueError('视频文件无效')
    title = re.sub(r'[\x00-\x1f\x7f\ud800-\udfff\u202a-\u202e\u2066-\u2069<>:"/\\|?*]', ' ', title)
    title = ' '.join(title.split()).strip(' .')
    title = re.sub(r'(?:\.(?:m3u8?|mpd|mp4|m4v|webm|flv|mov|mkv|ogv|avi|mpe?g|ts|3gp|wmv))+$', '', title, flags=re.I)
    title = title.encode('utf-8')[:210].decode('utf-8', 'ignore')[:70].rstrip(' .') or '视频'
    if re.match(r'(?i)^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)', title):
        title = '_' + title
    # The job folder is on the destination volume. Link atomically, without replacing files.
    for index in range(10000):
        suffix = f' ({index})' if index else ''
        target = DESTINATION / f'{title}{suffix}{source.suffix}'
        try:
            os.link(source, target)
        except FileExistsError:
            continue
        return target
    raise ValueError('同名文件过多')


def terminate(process):
    if process.poll() is None:
        if sys.platform == 'win32':
            subprocess.run([os.path.join(os.environ['SystemRoot'], 'System32', 'taskkill.exe'),
                            '/T', '/F', '/PID', str(process.pid)],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        else:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        if process.poll() is None:
            process.kill()
    process.wait()


def check_folder(folder):
    if folder.is_symlink() or folder.resolve().parent != DESTINATION.resolve():
        raise ValueError('任务目录无效')
    if folder.exists() and any(entry.is_symlink() or not entry.is_file()
                               for entry in folder.iterdir()):
        raise ValueError('任务暂存文件无效')


def show(path):
    if sys.platform == 'win32':
        args = ['/select,', str(path)] if path else [str(DESTINATION)]
        subprocess.Popen([os.path.join(os.environ['SystemRoot'], 'explorer.exe'), *args],
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
    else:
        args = ['-R', str(path)] if path else [str(DESTINATION)]
        subprocess.run(['/usr/bin/open', *args], check=True,
                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)


class Host:
    def __init__(self):
        self.active = {}
        self.paused = set()
        self.completed = {}
        self.lock = threading.Lock()

    def watch(self, process, job_id, title, folder):
        result = {'error': '下载进程异常退出，请检查本地引擎安装'}
        with process.stdout:
            for line in process.stdout:
                try:
                    event = json.loads(line)
                except ValueError:
                    continue
                with self.lock:
                    if self.active.get(job_id) is not process:
                        return
                    if event.get('state') == 'running':
                        if job_id not in self.paused:
                            send(id=job_id, **event)
                    else:
                        result = event
        process.wait()
        with self.lock:
            if self.active.get(job_id) is not process:
                return
            del self.active[job_id]
            self.paused.discard(job_id)
            try:
                if process.returncode or 'file' not in result:
                    raise ValueError(result.get('error', '下载失败'))
                output = publish(folder, result['file'], result.get('title') or title)
                self.completed[job_id] = output
                shutil.rmtree(folder, ignore_errors=True)
                send(id=job_id, state='done', filename=str(output))
            except (ValueError, OSError) as error:
                partial = any(file.stat().st_size for file in folder.glob('media.*')
                              if file.suffix not in ('.version', '.ytdl', '.tmp'))
                if not partial:
                    shutil.rmtree(folder, ignore_errors=True)
                send(id=job_id, state='error', error=str(error), partial=partial)

    def dispatch(self, request):
        if not isinstance(request, dict):
            raise ValueError('消息格式错误')
        action = request.get('action')
        if action == 'ping':
            return send(state='ready', maxTasks=6, sessionCookies=True)
        job_id = request.get('id')
        if not isinstance(job_id, str) or not UUID.fullmatch(job_id):
            raise ValueError('任务编号无效')
        folder = DESTINATION / ('.' + job_id)
        pause_file = folder / 'paused'
        if action == 'show':
            DESTINATION.mkdir(parents=True, exist_ok=True)
            return show(self.completed.get(job_id))
        if action in ('pause', 'cancel'):
            if job_id in self.completed:
                return send(id=job_id, state='done', filename=str(self.completed[job_id]))
            if action == 'cancel':
                self.paused.discard(job_id)
                if job_id in self.active:
                    terminate(self.active.pop(job_id))
                if folder.exists():
                    check_folder(folder)
                    shutil.rmtree(folder)
            elif job_id in self.active:
                # 保持已解析的轨道、连接和合并位置。暂停任务不占下载并发名额。
                pause_file.touch()
                self.paused.add(job_id)
            return send(id=job_id, state='paused' if action == 'pause' else 'cancelled')
        if action != 'start':
            raise ValueError('不支持的操作')
        validate(request)
        if job_id in self.active and job_id not in self.paused:
            return
        if len(self.active) - len(self.paused) >= 6:
            raise ValueError('已有六项任务在运行')
        if job_id in self.paused:
            if request.get('resume'):
                pause_file.unlink(missing_ok=True)
                self.paused.remove(job_id)
                return
            # 旧客户端显式重新启动，先结束旧进程再打开同一目录。
            terminate(self.active.pop(job_id))
            self.paused.remove(job_id)
        check_folder(folder)
        folder.mkdir(parents=True, exist_ok=True, mode=0o700)
        pause_file.unlink(missing_ok=True)
        process = None
        try:
            process = subprocess.Popen([sys.executable, '-I', WORKER], cwd=folder,
                env=dict(os.environ, YTDLP_NO_PLUGINS='1'),
                start_new_session=sys.platform != 'win32', stdin=subprocess.PIPE,
                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
            with process.stdin:
                process.stdin.write(json.dumps(request).encode('utf-8'))
        except OSError:
            if process:
                terminate(process)
            raise
        self.completed.pop(job_id, None)
        self.active[job_id] = process
        threading.Thread(target=self.watch, daemon=True,
                         args=(process, job_id, request.get('title', ''), folder)).start()

    def run(self):
        try:
            while len(header := sys.stdin.buffer.read(FRAME.size)) == FRAME.size:
                length, = FRAME.unpack(header)
                if length > 1024 * 1024:
                    break
                payload = sys.stdin.buffer.read(length)
                if len(payload) != length:
                    break
                with self.lock:
                    request = None
                    try:
                        request = json.loads(payload)
                        self.dispatch(request)
                    except (ValueError, OSError, subprocess.SubprocessError, RecursionError) as error:
                        job_id = request.get('id') if isinstance(request, dict) else None
                        send(id=job_id if isinstance(job_id, str) and UUID.fullmatch(job_id) else None,
                             state='error', error=str(error))
                    finally:
                        # 避免连接在等待下一条消息时继续引用会话数据。
                        del request, payload
        finally:
            with self.lock:
                for process in self.active.values():
                    terminate(process)
                self.active.clear()


if __name__ == '__main__':
    if sys.platform == 'win32':
        import msvcrt
        for stream in (sys.stdin, sys.stdout):
            msvcrt.setmode(stream.fileno(), os.O_BINARY)
    Host().run()
