"""Install or unregister the current user's Chrome Native Messaging host."""

import argparse
import json
from pathlib import Path
import subprocess
import sys


NAME = 'com.streamcatch.engine'
ORIGIN = 'chrome-extension://kbcmaaplfafiaofdhibkigcfppanjjad/'
NATIVE = Path(__file__).resolve().parent
ROOT = NATIVE.parent
KEY = rf'Software\Google\Chrome\NativeMessagingHosts\{NAME}'


def prepare_environment():
    if sys.version_info < (3, 11):
        raise SystemExit('请安装 Python 3.11 或更高版本后重试。')
    venv = ROOT / '.venv'
    python = venv / ('Scripts/python.exe' if sys.platform == 'win32' else 'bin/python')
    if not python.is_file():
        subprocess.run([sys.executable, '-m', 'venv', venv], check=True)
    subprocess.run([python, '-I', '-m', 'pip', 'install', '-r', ROOT / 'requirements.txt'], check=True)
    subprocess.run([python, '-I', '-c',
                    'import yt_dlp, imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())'],
                   check=True)


def register(home, platform, uninstall):
    if platform == 'win32':
        import winreg
        folder = home / 'AppData/Local/StreamCatch'
        launcher = NATIVE / 'host.cmd'
    elif platform == 'darwin':
        folder = home / 'Library/Application Support/Google/Chrome/NativeMessagingHosts'
        launcher = NATIVE / 'host.command'
    else:
        raise SystemExit('本地引擎安装支持 macOS 和 Windows。')

    manifest = folder / f'{NAME}.json'
    if uninstall:
        if platform == 'win32':
            try:
                winreg.DeleteKey(winreg.HKEY_CURRENT_USER, KEY)
            except FileNotFoundError:
                pass
        manifest.unlink(missing_ok=True)
        return manifest

    if platform == 'darwin' and not launcher.stat().st_mode & 0o100:
        launcher.chmod(launcher.stat().st_mode | 0o100)
    folder.mkdir(parents=True, exist_ok=True)
    data = {'name': NAME, 'description': 'StreamCatch video downloader',
            'path': str(launcher), 'type': 'stdio', 'allowed_origins': [ORIGIN]}
    temp = manifest.with_suffix('.tmp')
    temp.write_text(json.dumps(data, indent=2), encoding='utf-8')
    temp.replace(manifest)
    if platform == 'win32':
        winreg.SetValue(winreg.HKEY_CURRENT_USER, KEY, winreg.REG_SZ, str(manifest))
    return manifest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--uninstall', action='store_true', help='移除当前用户的 Chrome 注册')
    args = parser.parse_args()
    if sys.platform not in ('win32', 'darwin'):
        parser.error('本地引擎安装支持 macOS 和 Windows。')
    if not args.uninstall:
        prepare_environment()
    manifest = register(Path.home(), sys.platform, args.uninstall)
    print('已移除本地引擎注册' if args.uninstall else '本地引擎安装成功', manifest)


if __name__ == '__main__':
    main()
