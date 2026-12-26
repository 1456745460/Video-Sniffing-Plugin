<a name="streamcatch"></a>
<p align="center">
  <img src="public/icon128.png" width="84" height="84" alt="流捕图标">
</p>

<h1 align="center">流捕 · StreamCatch</h1>

<p align="center">
  <strong>在 Chrome 里识别网页视频，选择画质，批量保存到本机。</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Chrome-124%2B-00795C?style=flat-square" alt="Chrome 124+">
  <img src="https://img.shields.io/badge/Manifest-V3-00795C?style=flat-square" alt="Manifest V3">
  <img src="https://img.shields.io/badge/macOS-Windows-326C85?style=flat-square" alt="macOS 与 Windows">
</p>

<p align="center">
  <a href="#快速安装">快速安装</a> ·
  <a href="#下载方式">下载方式</a> ·
  <a href="#本地增强引擎">本地增强引擎</a> ·
  <a href="#常见问题">常见问题</a> ·
  <a href="#开发与测试">开发与测试</a>
</p>

播放视频后，流捕会列出当前标签页捕获的资源。你可以复制链接、下载单条视频，或勾选多条加入队列。**浏览器就能处理视频直链和 HLS 点播**，需要解析网页或下载静态 DASH 时，再安装本地增强引擎。

| 当前页面 · 选择资源 | 下载中 · 查看分片进度 | 深色模式 · 调整设置 |
| :---: | :---: | :---: |
| ![识别 MP4 和 HLS，支持多选下载](docs/preview.png) | ![HLS 任务的下载速度、处理速度和剩余时间](docs/hls.png) | ![引擎、画质、并发上限和外观设置](docs/settings.png) |

## 快速安装

适用于 macOS 和 Windows 上的 **Chrome 124+**。从源码构建需要 Git、Node.js 22.12+ 和 npm。已有 `StreamCatch.zip` 安装包时，完整解压后直接从第 2 步开始。

### 1. 构建扩展

```bash
git clone https://github.com/1456745460/Video-Sniffing-Plugin.git
cd Video-Sniffing-Plugin
npm ci
npm run build
```

构建完成后，项目根目录会生成 `dist/`。GitHub 的 **Download ZIP** 提供源码，解压后在项目根目录执行上面最后两条命令即可。

### 2. 加载到 Chrome

打开 `chrome://extensions/`，开启右上角的「开发者模式」，点击「加载已解压的扩展程序」，选择包含 `manifest.json` 的 **`dist/` 文件夹**。在工具栏的扩展列表中固定「流捕」。

### 3. 下载第一个视频

1. 刷新视频网页并开始播放，点击工具栏上的流捕图标。
2. 在「当前页面」点击资源右侧的下载按钮，或勾选多条后点击「下载所选」。
3. 在「下载中」暂停、继续或取消任务。批量操作可选「全部暂停」「全部继续」，在「历史记录」可点「重试全部失败」。完成后，点击「历史记录」里的文件夹图标定位文件。

> [!TIP]
> 关闭弹窗后任务会继续运行。重启 Chrome 后，在「下载中」点击「继续」恢复中断的任务。下载失败时，在「历史记录」中点击该任务的「继续」。

## 下载方式

| 页面上的资源 | 选择哪个入口 | 如何处理 |
| --- | --- | --- |
| MP4、WebM、MOV、FLV 等直链 | 当前页面 → 下载 | 浏览器直接保存，支持 Range 的大文件可并行下载 |
| HLS 点播 `.m3u8` | 当前页面 → 下载 | 按清单顺序合并分片，输出 TS 或 MP4 |
| HLS 独立音轨 | 选择主清单并指定画质 | 按画质匹配默认音轨，合并为 MP4 |
| 静态 DASH `.mpd` | 连接本地引擎后点击下载 | 由 yt-dlp 和 FFmpeg 下载并合并音视频轨道 |
| 播放器只显示 `blob:` 地址 | 连接本地引擎后点击「下载网页视频」 | 由 yt-dlp 解析当前视频详情页 |

默认使用「智能选择」。连接本地引擎后，直链仍由浏览器处理，网页解析、HLS 和 DASH 优先交给本地引擎。遇到 HLS 403 或本地引擎无法处理的加密清单时，流捕会自动切换到浏览器。也可以在设置中选择「仅浏览器」或「优先本地」。

**画质选择**适用于多档清单和网页解析，默认选最高可用画质，也可设置 480p 到 2160p 的上限。直链采用源文件画质。

<details>
<summary><strong>并行下载、限流与速度指标</strong></summary>

- 队列默认同时执行 2 项任务，在设置里可选 1、2、3、4 或 6 项。调低上限后，正在运行的任务会继续，新任务等待空位。每项默认最多 8 路并行请求，可选 4、8、16 或 32 路。音视频分轨共用一个上限。
- 服务器支持 Range 时，浏览器按文件大小选用 2、4、8 或 16 MiB 的分块。分块独立写入，完成一块就补充下一块，最后按序组合。服务器忽略 Range 并返回完整文件时，流捕直接保存该响应。
- 浏览器 HLS 最多预取约两轮分片，缓存达到 64 MiB 后暂停补充。普通拼接直接复用分片文件，重新封装时另写成品。浏览器直链分块和 HLS 分片共享调度名额，全局 48 路、同源 32 路。遇到 HTTP 429、503、超时或吞吐下降且延迟上升时，会降低并发，遵循 `Retry-After`，待传输稳定后逐步恢复。
- 「下载」显示最近约 2 秒接收分片的速度，「处理」显示同期输出文件的增长速度。「并发」显示当前请求数与动态上限，「剩余」根据写入或封装进度估算。

</details>

<details>
<summary><strong>HLS 格式与兼容范围</strong></summary>

浏览器支持字节范围、时间轴切换、多段初始化和独立音轨。标准 AES-128（identity）清单需提供可访问的 16 字节密钥。需要重新封装时，流捕使用随扩展打包的 Mediabunny 输出 MP4，源编码须兼容 MP4。

当前支持点播。直播、缺失分片、仅关键帧清单、SAMPLE-AES 和 DRM 超出支持范围。

</details>

## 本地增强引擎

网页解析和静态 DASH 下载需要 **Python 3.11+**。将项目放在准备长期保留的位置，保持 `native/` 与 `requirements.txt` 同级，然后联网运行对应的安装脚本。

| 系统 | 双击安装 | 在项目根目录运行 | 移除注册 |
| --- | --- | --- | --- |
| macOS | `native/install.command` | `python3 native/install.py` | `native/uninstall.command` |
| Windows | `native/install.cmd` | `py -3 native\install.py` | `native/uninstall.cmd` |

脚本会创建或复用项目内的 `.venv`，安装 yt-dlp 和 FFmpeg 相关依赖，并为当前用户注册 Chrome 本地消息服务。重新打开流捕，在「设置」中确认 **本地增强引擎 · 已连接**。移动项目后请重新运行安装脚本。[查看安装、卸载与自测说明](native/README.md)

## 常见问题

### 为什么列表里没有视频？

先在原页面播放视频，再点击「重新扫描」。如果只能看到 `blob:` 地址，打开单个视频的详情页，在本地引擎已连接时点击「下载网页视频」。

<details>
<summary>哪些网站可以用「下载网页视频」？</summary>

项目的离线网址匹配记录中，B 站、抖音、小红书、腾讯视频、爱奇艺、优酷、芒果 TV、微博、YouTube、TikTok、Instagram、Vimeo、X 和 Facebook 的示例链接均匹配到 yt-dlp 专用提取器。实际下载取决于提取器版本、页面结构与访问条件。快手示例链接未匹配到专用提取器，可在播放后查看「当前页面」捕获的资源。

</details>

### 网站要求登录或提示 Sign in to confirm 怎么办？

在 Chrome 原播放页登录并确认视频能播放。打开流捕「设置」→「使用浏览器登录状态」，同意 Chrome 的 Cookie 权限提示后，在「历史记录」找到失败任务点「继续」。使用旧安装包时，请同时更新本地引擎和扩展，再重新加载扩展。

该开关适用于各网站的本地引擎任务，默认关闭。新任务和失败重试会读取所选网址当前匹配的普通 Cookie，包括 HttpOnly。关闭开关会撤销权限，已启动的进程继续使用启动时的会话。需要变更账号时请重新开始任务。网站仍可能要求单独验证，使用分区 Cookie、网页存储令牌或设备验证的网站可能无法复用登录状态。

### 下载提示 HTTP 403 怎么办？

保留原播放页。浏览器引擎会尝试从捕获资源的页面发起请求。若网站要求登录或验证，请在原页完成后重新播放。重新捕获到相同地址时，在「历史记录」点击「继续」。如果地址已变化，从「当前页面」发起新任务。

### 文件保存在哪里？暂停后能续传吗？

浏览器将文件保存到 Chrome 下载目录下的 `StreamCatch/`，本地引擎保存到用户主目录下的 `Downloads/StreamCatch/`。点击「暂停」保留进度，点击「继续」恢复下载。

- 手动暂停后，在原任务点「继续」。浏览器会提交直链已写入的字节，本地引擎会保留下载进程和已解析的轨道。连接断开后，直链优先使用 ETag 或 Last-Modified 校验版本并按 Range 继续。没有版本标识时，浏览器会抽查已保存数据的首尾，无法核对或不匹配时重新下载。本地引擎会重新下载缺少版本标识的 HTTP 轨道。只提供完整响应的服务器需要重新传输整个文件。
- HLS（含标准 AES-128）和静态 DASH 复用已完成的分片和音视频轨道。网页视频按解析出的实际格式恢复。分片地址中常见的临时签名刷新时可以复用缓存。资源版本、轨道或分片顺序改变时会重新下载。
- 浏览器 HLS 的进度按已保存的分片计算。重启后合并或封装会重新读取本地分片，网络只请求缺失的部分。
- 下载完成或主动取消会删除该任务的暂存文件。设置页显示扩展的浏览器存储估算用量。「清除失败记录及断点」只处理失败任务，「清空记录及断点」还会清空已完成和已取消的记录。若本地引擎离线，待清理任务会保留到重连后收到清理回执。

## 权限与数据

- **网页访问与网络请求**用于识别标签页及嵌套播放器中的媒体。页面跳转时，流捕清理旧页面的资源列表。浏览器请求可携带站点允许的会话凭据。
- **存储与下载**用于在 Chrome 会话中保存捕获列表、缩略图和已结束的记录，在本机保存偏好设置、未完成及失败任务的地址和断点。离屏文档负责后台处理和暂存文件，Chrome 负责最终保存。
- **Native Messaging** 用于连接本机安装的增强引擎。授权使用登录状态后，扩展按任务将匹配的 Cookie 通过本机管道传入引擎内存，按域名、路径、有效期和安全连接要求匹配请求。扩展的任务记录和断点不保存 Cookie 值。

## 开发与测试

扩展使用 Vue 3、TypeScript 和 Vite 构建。弹窗和下载管理器位于 [src/](src/)，媒体识别、任务调度和浏览器下载逻辑位于 [public/](public/)，Python 本地引擎位于 [native/](native/)。

```bash
npm test
npm run build
```

修改源码后重新构建，再到 `chrome://extensions/` 重新加载流捕。

<details>
<summary><strong>运行浏览器集成测试和 Python 自测</strong></summary>

先完成扩展构建，并在项目根目录的 `.venv` 中安装 `requirements.txt` 所列依赖。浏览器测试会启动临时 Chromium 配置，使用本地测试媒体验证下载结果。

```bash
npx playwright-core install chromium
npm run test:browser
```

macOS 可额外验证 Chrome 与本地引擎的通信、HLS 下载和 DASH 分轨合并。

```bash
TEST_NATIVE=1 node tests/browser.mjs
```

Python 自测在 macOS 执行 `.venv/bin/python -m unittest discover -s native`，在 Windows 执行 `.venv\Scripts\python.exe -m unittest discover -s native`。

</details>

---

<p align="center">
  <a href="public/THIRD-PARTY-NOTICES.txt">第三方组件声明</a> ·
  <a href="#streamcatch">返回顶部</a>
</p>
