# 流捕本地引擎

适用于 macOS 和 Windows 的 Google Chrome。安装前请准备 **Python 3.11 或更高版本**，并把项目解压到准备长期保留的位置。保留同级的 `native/` 与 `requirements.txt`。首次安装需要联网下载依赖和 FFmpeg。

| 系统 | 双击安装 | 双击卸载 |
| --- | --- | --- |
| macOS | `install.command` | `uninstall.command` |
| Windows | `install.cmd` | `uninstall.cmd` |

也可从项目根目录运行。macOS 使用 `python3 native/install.py`，Windows 使用 `py -3 native\install.py`。卸载时在命令末尾加 `--uninstall`。Windows 安装 Python 时可开启 Python Launcher 或把 Python 加入 PATH。

安装脚本在项目根目录创建或复用 `.venv`，安装固定版本的 yt-dlp 和 imageio-ffmpeg，验证 FFmpeg 后为当前用户注册 `com.streamcatch.engine`。Chrome 只允许扩展 `kbcmaaplfafiaofdhibkigcfppanjjad` 调用。重新打开流捕弹窗并选择本地引擎即可。移动整个项目后请重新安装。

- macOS 注册文件位于 `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/`。
- Windows 注册文件位于 `%USERPROFILE%\AppData\Local\StreamCatch`，注册表位置为 `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.streamcatch.engine`。
- 卸载会移除上述注册。已下载的视频和项目的 `.venv` 保留在本地。

## 网页解析环境

部分网站（包括 YouTube）需要 JavaScript 运行时才能提供完整格式。网页任务会启用本机的 Node.js 22+ 或 Deno 2.3+，查找范围包括系统 PATH、Homebrew、默认 nvm 版本目录和 Deno 用户安装目录。安装运行时后请重新启动 Chrome。

如果提示最低可用画质超过设置上限，请调整优先画质后从原页面重新添加任务。历史记录里的「继续」会沿用原任务的画质设置。如果只返回预览图或音频，请在原页面确认登录、验证和播放状态。

## 下载和恢复

下载保存到用户主目录下的 `Downloads/StreamCatch`，重名文件自动加序号。队列默认同时运行 2 项任务，可在扩展设置中调整到最多 6 项。每项任务的 4–32 个线程用于分片下载。自动画质选最高可用档，指定画质时以已知视频高度为上限。直链或未标注高度的媒体沿用源文件画质。

手动暂停时，引擎保留当前下载进程，暂停的任务会让出并发名额。点击原任务的「继续」可接着传输。失败或关闭 Chrome 后，直链和网页解析出的 HTTP 音视频轨道在服务器支持 Range 且提供可用的版本标识时可从已写入磁盘的位置续传。HLS、DASH 复用已完成的分片，重新按序合并。常见临时签名参数刷新时可复用分片，轨道或分片内容标识改变时会重新下载。链接过期时需要重新获取。

暂存文件保留在下载目录中以任务编号命名的隐藏目录下。完成、取消或清空失败记录时会清理对应的暂存文件。点击定位可在 Finder 或资源管理器中查看输出，连接重建后会打开下载目录。

本地引擎通过 HTTP(S) 处理单个视频页、直链以及未加密的 HLS 和静态 DASH 点播。遇到直播、合集、加密清单和 DRM 会停止。网页支持情况取决于 yt-dlp 的站点适配和页面访问条件。

### 使用已登录的 Chrome 会话

在原网页完成登录，在流捕设置中勾选「使用浏览器登录状态」并允许 Cookie 权限。新建或重试失败任务时，扩展将所选网页或媒体地址匹配的非分区 Cookie 通过 Native Messaging 交给本地引擎。每个下载进程独立使用内存 CookieJar，按主机、域名、路径、有效期和 HTTPS 要求发送。关闭开关会撤销后续读取权限。已启动的任务沿用原会话，站点额外的交互验证需在原页完成。

## 本地自测

在项目根目录用 `.venv/bin/python -m unittest discover -s native` 运行。Windows 使用 `.venv\Scripts\python.exe -m unittest discover -s native`。测试使用本机 HTTP 服务、临时目录、模拟的 Windows 注册表及 FFmpeg 生成的无声视频。
