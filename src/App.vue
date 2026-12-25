<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import {
  ArrowDownToLine,
  ChevronDown,
  CircleAlert,
  CircleCheck,
  Compass,
  Copy,
  Download,
  ExternalLink,
  Film,
  FolderOpen,
  Gauge,
  History,
  Layers,
  Monitor,
  Pause,
  Play,
  Radar,
  RefreshCw,
  Settings2,
  Trash2,
  X,
  Zap,
} from 'lucide-vue-next'
import { engineFor, mediaTitle } from '../public/media.js'

type Media = {
  url: string
  kind: string
  height?: number
  size: number
  duration?: number
  poster?: string
  title?: string
}
type Task = {
  id: string
  state: string
  title: string
  filename?: string
  kind: string
  speed: number
  engine: string
  bytes: number
  total: number
  progress?: number
  threads: number
  hls?: {
    active: number
    limit: number
    count: number
    total: number
    encrypted: boolean
    latency: number
    output: number
    remaining: number
  }
  error?: string
}
const labels: Record<string, string> = {
  queued: '排队中',
  running: '下载中',
  saving: '保存中',
  stopping: '正在暂停',
  cancelling: '正在取消',
  paused: '已暂停',
  done: '已完成',
  cancelled: '已取消',
  error: '下载失败',
}
const params = new URLSearchParams(location.search)
const wide = params.has('manager')
const screen = ref(wide ? 1 : 0)
const tabs = ['当前页面', '下载中', '历史记录']
const showSettings = ref(false)
const settings = ref({ engine: 'auto', quality: 0, threads: 8, theme: 'auto' })
const tabId = ref(Number(params.get('tab')))
const site = ref({ ready: false, url: '', title: '' })
const items = ref<Media[]>([])
const tasks = ref<Task[]>([])
const selected = ref<string[]>([])
const notice = ref('')
const scanning = ref(false)
const busy = ref(false)
const finished = (task: Task) => ['done', 'cancelled', 'error'].includes(task.state)
const current = computed(() => tasks.value.filter((t) => !finished(t)))
const history = computed(() => tasks.value.filter(finished))
const list = computed(() => (screen.value === 1 ? current.value : history.value))
const speed = computed(() =>
  current.value.reduce((sum, t) => sum + (t.state === 'running' ? t.speed : 0), 0),
)
const enabled = computed(() => site.value.ready && settings.value.engine !== 'browser')
const blocked = (m: Media) => engineFor(m.kind, site.value.ready, settings.value.engine) === 'blocked'
const available = computed(() => items.value.filter((m) => !blocked(m)).map((m) => m.url))
const all = computed(() => selected.value.length > 0 && selected.value.length === available.value.length)
const hostname = (url: string) =>
  url.startsWith('http') ? new URL(url).hostname.replace(/^www\./, '') : ''
const fraction = (task: Task) =>
  Math.min(1, task.progress ?? (task.total > 0 ? task.bytes / task.total : 0))
function bytes(n: number) {
  if (!n || n < 0) return '0 B'
  const exponent = Math.min(4, Math.floor(Math.log(n) / Math.log(1024)))
  return (
    (n / 1024 ** exponent).toFixed(exponent === 0 ? 0 : 1) +
    ' ' +
    ['B', 'KB', 'MB', 'GB', 'TB'][exponent]
  )
}
function clock(sec: number) {
  return [Math.floor(sec / 3600), Math.floor(sec / 60) % 60, sec % 60]
    .slice(sec < 3600 ? 1 : 0)
    .map((n) => String(n).padStart(2, '0'))
    .join(':')
}
const title = (m: Media) => mediaTitle(m, site.value.title, items.value.length)
let timeout: number
function toast(text: string) {
  notice.value = text
  clearTimeout(timeout)
  timeout = window.setTimeout(() => (notice.value = ''), 3000)
}
async function command(action: string, extra: object = {}) {
  try {
    const result = await chrome.runtime.sendMessage({ action, tabId: tabId.value, ...extra })
    if (result?.error) throw Error(result.error)
    return result
  } catch (err) {
    toast((err as Error).message)
  }
}
const taskActions: Record<string, string> = {
  queued: '暂停',
  running: '暂停',
  stopping: '暂停中',
  paused: '继续',
  error: '继续',
}
function toggleDownload(task: Task) {
  if (task.state === 'stopping') return
  if (task.state === 'error') screen.value = 1
  const pause = task.state === 'queued' || task.state === 'running'
  command(pause ? 'pause' : 'resume', { id: task.id })
}
async function scan() {
  scanning.value = true
  const result = await command('scan')
  if (result) site.value = result
  setTimeout(() => (scanning.value = false), 400)
}
async function add(urls: string[], page = false) {
  if (busy.value) return
  busy.value = true
  const response = await command('add', { urls, page, settings: { ...settings.value } })
  busy.value = false
  if (response?.added) {
    selected.value = []
    screen.value = 1
    if (!current.value.length) screen.value = 2
  }
}
async function copy(url: string) {
  try {
    await navigator.clipboard.writeText(url)
    toast('已复制视频地址')
  } catch {
    toast('复制失败，请保持窗口处于前台')
  }
}
function manager() {
  chrome.tabs.create({ url: chrome.runtime.getURL('index.html?manager=1&tab=' + tabId.value) })
}
function refresh(data: Record<string, any>) {
  const key = 'page:' + tabId.value
  if (key in data) {
    items.value = data[key] || []
    selected.value = selected.value.filter((url) => available.value.includes(url))
  }
  if (data.tasks) tasks.value = data.tasks
}
onMounted(async () => {
  if (!tabId.value)
    tabId.value = (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id || 0
  const stored = await chrome.storage.local.get('settings')
  Object.assign(settings.value, stored.settings)
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'session')
      refresh(Object.fromEntries(Object.entries(changes).map(([k, v]) => [k, v.newValue])))
    if (area === 'local' && changes.settings) Object.assign(settings.value, changes.settings.newValue)
  })
  refresh(await chrome.storage.session.get(['page:' + tabId.value, 'tasks']))
  await scan()
  setInterval(() => {
    if (current.value.length && !document.hidden) command('poll')
  }, 1000)
})
watch(current, (now, previous) => {
  if (previous.length && !now.length && screen.value === 1 && history.value.length) screen.value = 2
})
watch(
  settings,
  (value) => {
    chrome.storage.local.set({ settings: { ...value } })
    selected.value = selected.value.filter((url) => available.value.includes(url))
  },
  { deep: true },
)
</script>

<template>
  <main :class="{ wide }" :data-theme="settings.theme">
    <header>
      <img src="/icon48.png" width="32" height="32" alt="" />
      <h1>流捕</h1>
      <b class="brand">StreamCatch</b>
      <div class="space" />
      <button v-if="!wide" title="打开下载管理器" @click="manager"><ExternalLink /></button>
      <button :title="showSettings ? '返回' : '设置'" @click="showSettings = !showSettings">
        <X v-if="showSettings" /><Settings2 v-else />
      </button>
    </header>
    <section class="settings" v-if="showSettings">
      <h2>下载设置</h2>
      <label
        >下载引擎<select v-model="settings.engine">
          <option value="auto">智能选择</option>
          <option value="browser">仅浏览器</option>
          <option value="native" :disabled="!site.ready">优先本地</option>
        </select></label
      >
      <label
        >优先画质<select v-model="settings.quality">
          <option v-for="n in [0, 2160, 1440, 1080, 720, 480]" :value="n">
            {{ n ? n + 'p' : '最高画质' }}
          </option>
        </select></label
      >
      <label
        >并行请求上限<select v-model="settings.threads">
          <option v-for="n in [4, 8, 16, 32]" :value="n">{{ n }} 路</option>
        </select></label
      >
      <label
        >外观<select v-model="settings.theme">
          <option value="auto">跟随系统</option>
          <option value="light">浅色</option>
          <option value="dark">深色</option>
        </select></label
      >
      <aside>
        <strong><Zap /> 本地增强引擎 · {{ site.ready ? '已连接' : '未连接' }}</strong>
        <p v-if="site.ready">智能选择优先用本地引擎处理网页、HLS 和 DASH。遇到 HLS 403 或加密清单时会切换到浏览器。</p>
        <p v-else>
          浏览器支持 HLS 分轨合并和标准 AES-128。解析网页或下载 DASH 需安装本地引擎。打开安装包中的 native 文件夹，Mac 运行
          install.command，Windows 运行 install.cmd。
        </p>
        <button class="link" @click="scan"><RefreshCw :class="{ spin: scanning }" /> 重新检测</button>
      </aside>
      <p>文件保存至下载目录下的 StreamCatch 文件夹。并发数受服务器和视频格式限制。</p>
    </section>
    <template v-else>
      <nav>
        <button v-for="(label, i) in tabs" :class="{ on: screen === i }" @click="screen = i">
          <span>{{ label }}</span
          ><small v-if="i === 0 || (i === 1 && current.length)">{{
            i === 0 ? items.length : current.length
          }}</small>
        </button>
      </nav>
      <template v-if="screen === 0">
        <section class="bar">
          <Compass /><span class="ellipsis">{{ hostname(site.url) || '当前标签页' }}</span>
          <div class="space" />
          <button
            v-if="enabled && hostname(site.url)"
            class="link"
            title="用本地引擎解析当前网页并下载"
            @click="add([], true)"
          >
            <Zap /> 下载网页视频
          </button>
          <button title="重新扫描" @click="scan"><RefreshCw :class="{ spin: scanning }" /></button>
        </section>
        <section v-if="items.length" class="rows">
          <article
            v-for="m in items"
            :key="m.url"
            :data-url="m.url"
            :class="{ selected: selected.includes(m.url) }"
          >
            <input
              type="checkbox"
              :value="m.url"
              v-model="selected"
              :aria-label="'选择 ' + title(m)"
              :disabled="blocked(m)"
            />
            <div class="thumb" :class="m.kind">
              <img v-if="m.poster" :src="m.poster" alt="" /><Layers
                v-else-if="['HLS', 'DASH'].includes(m.kind)"
              /><Film v-else /><time v-if="m.duration">{{ clock(m.duration) }}</time>
            </div>
            <div class="info">
              <strong class="ellipsis" :title="title(m)">{{ title(m) }}</strong>
              <div class="meta">
                <b>{{ m.kind }}</b
                ><span v-if="m.height">{{ m.height }}p</span
                ><span v-if="m.size">{{ bytes(m.size) }}</span
                ><span v-if="blocked(m)">需本地引擎</span>
              </div>
              <span class="ellipsis source" :title="m.url">{{ hostname(m.url) }}</span>
            </div>
            <button title="复制地址" @click="copy(m.url)"><Copy /></button>
            <button
              class="download"
              :disabled="busy"
              :title="blocked(m) ? '安装本地引擎' : '下载'"
              @click="blocked(m) ? (showSettings = true) : add([m.url])"
            >
              <Zap v-if="blocked(m)" /><Download v-else />
            </button>
          </article>
        </section>
        <section v-else class="empty">
          <div class="radar"><i /><i /><i /><Radar /></div>
          <h2>{{ hostname(site.url) ? '正在侦测视频' : '请打开视频网页' }}</h2>
          <p>
            {{
              hostname(site.url)
                ? '在页面中播放视频，资源会自动出现在这里'
                : '切换到普通网页后，点击流捕图标查看资源'
            }}
          </p>
          <button v-if="hostname(site.url)" class="outline" @click="scan">
            <RefreshCw :class="{ spin: scanning }" /> 重新扫描
          </button>
        </section>
        <section v-if="items.length" class="batch">
          <label
            ><input
              type="checkbox"
              :checked="all"
              :indeterminate="!!selected.length && !all"
              :disabled="!available.length"
              @change="selected = all ? [] : [...available]"
            />
            全选</label
          >
          <div class="space" />
          <label class="quality"
            >{{ settings.quality ? settings.quality + 'p' : '最高画质' }}<ChevronDown /><select
              v-model="settings.quality"
              aria-label="优先画质"
            >
              <option v-for="n in [0, 2160, 1440, 1080, 720, 480]" :value="n">
                {{ n ? n + 'p' : '最高画质' }}
              </option>
            </select></label
          >
          <button
            class="primary"
            :disabled="busy || !available.length"
            @click="add(selected.length ? selected : available)"
          >
            <ArrowDownToLine />{{ selected.length ? '下载所选' : '全部下载'
            }}{{ ' (' + (selected.length || available.length) + ')' }}
          </button>
        </section>
      </template>
      <template v-else>
        <section class="bar">
          <Gauge v-if="screen === 1" /><History v-else />{{ screen === 1 ? '进行中' : '下载记录' }} ·
          {{ list.length }} 个任务
          <div class="space" />
          <button v-if="screen === 2 && list.length" @click="command('clear')">
            <Trash2 /> 清空记录{{ history.some((t) => t.error) ? '及断点' : '' }}
          </button>
        </section>
        <section v-if="list.length" class="rows">
          <article v-for="t in list" :key="t.id" class="task">
            <div class="file" :class="t.state">
              <CircleCheck v-if="t.state === 'done'" /><CircleAlert
                v-else-if="t.error"
              /><ArrowDownToLine v-else />
            </div>
            <div class="info">
              <strong class="ellipsis" :title="t.filename || t.title">{{ t.title }}</strong>
              <div class="meta">
                <span>{{ labels[t.state] }}</span
                ><span>{{ t.kind }}{{ t.hls?.encrypted ? ' · AES-128' : '' }}</span
                ><span v-if="t.bytes">{{ bytes(t.bytes) }}</span
                ><span v-if="!t.hls && t.speed && t.state === 'running'">{{ bytes(t.speed) }}/s</span
                ><span v-if="!finished(t) && fraction(t)">{{ Math.floor(100 * fraction(t)) }}%</span>
              </div>
              <progress v-if="!finished(t)" :aria-label="t.title" :value="fraction(t) || undefined" max="1" />
              <div v-if="t.hls && t.state === 'running'" class="metrics">
                <span>下载 <b>{{ bytes(t.speed) }}/s</b></span>
                <span>处理 <b>{{ bytes(t.hls.output) }}/s</b></span>
                <span :title="'当前请求数 / 自适应上限，设置上限 ' + t.threads + ' 路'">
                  并发 <b>{{ t.hls.active }}/{{ t.hls.limit }}</b>
                </span>
                <span>分片 <b>{{ t.hls.count }}/{{ t.hls.total }}</b></span>
                <span>平均耗时 <b>{{ t.hls.count ? t.hls.latency + ' ms' : '—' }}</b></span>
                <span>剩余 <b>{{ t.hls.remaining ? clock(t.hls.remaining) : '—' }}</b></span>
              </div>
              <p class="err" v-if="t.error">{{ t.error }}</p>
            </div>
            <button
              v-if="t.state === 'done'"
              title="在文件夹中显示"
              @click="command('show', { id: t.id })"
            >
              <FolderOpen />
            </button>
            <button
              v-if="taskActions[t.state]"
              class="download task-action"
              :aria-disabled="t.state === 'stopping'"
              :aria-label="taskActions[t.state] + ' ' + t.title"
              :title="t.error ? '重试' : taskActions[t.state]"
              @click="toggleDownload(t)"
            >
              <Play v-if="t.state === 'paused' || t.state === 'error'" aria-hidden="true" />
              <Pause v-else aria-hidden="true" />
              {{ taskActions[t.state] }}
            </button>
            <button v-if="!finished(t) && t.state !== 'cancelling'" title="取消" @click="command('cancel', { id: t.id })">
              <X />
            </button>
          </article>
        </section>
        <section v-else class="empty">
          <History v-if="screen === 2" /><Download v-else />
          <h2>{{ screen === 1 ? '暂无下载任务' : '暂无历史记录' }}</h2>
          <button class="outline" @click="screen = 0">查看本页视频</button>
        </section>
      </template>
      <footer>
        <button @click="showSettings = true">
          <span class="dot" />{{ enabled ? '本地引擎已就绪' : '浏览器引擎' }}<span class="divider" />{{
            settings.threads
          }}
          路上限
        </button>
        <div class="space" />
        <button @click="screen = 1" v-if="current.length">
          <ArrowDownToLine />{{ bytes(speed) }}/s
        </button>
        <button v-else-if="!wide" @click="manager"><Monitor /> 下载管理</button>
      </footer>
    </template>
    <div v-if="notice" role="status">{{ notice }}</div>
  </main>
</template>
