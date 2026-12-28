<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import {
  ArrowDownToLine,
  Check,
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
  Pencil,
  Play,
  Radar,
  RefreshCw,
  Settings2,
  Trash2,
  X,
  Zap,
} from 'lucide-vue-next'
import { engineFor } from '../public/media.js'
import { downloadName, fileStem, originalName } from '../public/naming.js'

type Media = {
  url: string
  kind: string
  height?: number
  size: number
  duration?: number
  poster?: string
  title?: string
  customName?: string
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
  clearing?: boolean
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
const settings = ref({
  engine: 'auto', quality: 0, threads: 8, maxTasks: 2, theme: 'auto',
  customNaming: false, nameTemplate: '{title}',
})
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
const failed = computed(() => history.value.filter((task) => task.state === 'error' && !task.clearing))
const canPause = computed(() => current.value.some((task) => ['queued', 'running'].includes(task.state)))
const canResume = computed(() => current.value.some((task) => task.state === 'paused'))
const storageUsage = ref<number>()
const cookieAccess = ref(false)
const requestingAccess = ref(false)
const cookiePermission: chrome.permissions.Permissions = { permissions: ['cookies'] }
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
const variables = {
  title: '视频标题', pageTitle: '网页标题', site: '域名', quality: '画质',
  date: '日期', time: '时间', index: '批量序号', original: '原始名称',
}
const templateInput = ref<HTMLInputElement>()
const templatePreview = computed(() => downloadName(
  { url: 'https://cdn.example.com/Index.m3u8', title: '长夜微光 第12集', height: 1080 },
  { url: 'https://example.com', title: '长夜微光 第12集 - 影视' },
  settings.value.nameTemplate,
).title + '.mp4')
function insertVariable(key: string) {
  const input = templateInput.value!
  const token = '{' + key + '}'
  const start = input.selectionStart ?? input.value.length
  const end = input.selectionEnd ?? start
  if (input.value.length + token.length - (end - start) > input.maxLength) {
    return toast('文件名模板最多 150 个字符')
  }
  input.setRangeText(token, start, end, 'end')
  settings.value.nameTemplate = input.value
  input.focus()
}
const cards = computed(() => {
  const batch = selected.value.length ? selected.value : available.value
  const template = settings.value.customNaming ? settings.value.nameTemplate : '{title}'
  const batchUrls = items.value.filter((item) => batch.includes(item.url)).map((item) => item.url)
  return items.value.map((item) => {
    const position = Math.max(1, batchUrls.indexOf(item.url) + 1)
    const { title } = downloadName(item, site.value, template, position)
    return { ...item, displayName: title, original: originalName(item.url) }
  })
})
const editing = ref('')
const draft = ref('')
const invalidName = ref(false)
const vSelectName = {
  mounted(input: HTMLInputElement) {
    input.focus()
    input.select()
  },
}
let editRow: HTMLElement | null
function editName(event: MouseEvent, url: string, name: string) {
  editRow = (event.currentTarget as HTMLElement).closest('article')
  editing.value = url
  draft.value = name
  invalidName.value = false
}
async function closeEditor() {
  editing.value = ''
  await nextTick()
  editRow?.querySelector<HTMLButtonElement>('.edit-name')?.focus()
  editRow = null
}
async function saveName(reset = false) {
  if (busy.value) return
  const name = reset ? '' : fileStem(draft.value)
  if (!reset && !name) {
    invalidName.value = true
    editRow?.querySelector<HTMLInputElement>('input[type=text]')?.focus()
    return
  }
  busy.value = true
  const url = editing.value
  const response = await command('rename', { url, name })
  busy.value = false
  if (response && editing.value === url) await closeEditor()
}
function taskName(task: Task) {
  return task.state === 'done' && task.filename ? task.filename.split(/[\\/]/).pop() : task.title
}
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
  const pause = task.state === 'queued' || task.state === 'running'
  command(pause ? 'pause' : 'resume', { id: task.id }).then((result) => {
    if (result && task.state === 'error' && current.value.length) screen.value = 1
  })
}
async function runBatch(action: string) {
  if (busy.value) return
  busy.value = true
  try {
    const result = await command(action)
    if (!result) return
    if (action === 'retryAll' && current.value.length) screen.value = 1
    if (result.skipped) toast(`${result.skipped} 个任务未执行，请查看任务状态`)
    if (result.pending) toast('已提交清理，离线断点将在重连后清理')
    if (showSettings.value) await measureStorage()
  } finally {
    busy.value = false
  }
}
async function refreshPermission() {
  cookieAccess.value = await chrome.permissions.contains(cookiePermission)
}
async function changePermission(event: Event) {
  const input = event.target as HTMLInputElement
  requestingAccess.value = true
  try {
    if (input.checked) {
      const granted = await chrome.permissions.request(cookiePermission)
      if (!granted) toast('未授权使用浏览器登录状态')
    } else {
      await chrome.permissions.remove(cookiePermission)
    }
  } catch {
    toast('更新权限失败，请在扩展管理页面检查权限')
  } finally {
    await refreshPermission()
    input.checked = cookieAccess.value
    requestingAccess.value = false
  }
}
async function measureStorage() {
  const estimate = await navigator.storage.estimate().catch(() => null)
  storageUsage.value = estimate?.usage
}
watch(showSettings, (open) => {
  if (open) measureStorage()
})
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
    if (editing.value && !items.value.some((item) => item.url === editing.value)) editing.value = ''
    selected.value = selected.value.filter((url) => available.value.includes(url))
  }
  if (data.tasks) tasks.value = data.tasks
}
onMounted(async () => {
  if (!tabId.value)
    tabId.value = (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id || 0
  chrome.permissions.onAdded.addListener(refreshPermission)
  chrome.permissions.onRemoved.addListener(refreshPermission)
  chrome.tabs.onUpdated.addListener(async (id, change) => {
    if (id !== tabId.value || (!change.title && change.status !== 'complete')) return
    const info = await command('titles')
    if (info) site.value = { ...info, ready: site.value.ready }
  })
  await refreshPermission()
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
      <label for="max-tasks">同时下载任务数
        <select id="max-tasks" v-model="settings.maxTasks">
          <option v-for="n in [1, 2, 3, 4, 6]" :key="n" :value="n">{{ n }} 个任务</option>
        </select>
      </label>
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
      <label for="naming">文件命名
        <select id="naming" v-model="settings.customNaming">
          <option :value="false">智能命名</option>
          <option :value="true">自定义模板</option>
        </select>
      </label>
      <div v-if="settings.customNaming" class="naming">
        <label for="template">文件名模板</label>
        <p id="template-help">点击变量插入，扩展名按实际格式添加。留空使用智能命名。</p>
        <input id="template" ref="templateInput" v-model="settings.nameTemplate" name="template"
          type="text" maxlength="150" spellcheck="false" aria-describedby="template-help" />
        <div class="variables">
          <button v-for="(label, key) in variables" :key="key" type="button"
            :aria-label="'插入' + label + ' {' + key + '}'" @click="insertVariable(key)">{{ label }}</button>
        </div>
        <p>示例　<b>{{ templatePreview }}</b></p>
      </div>
      <div class="login-setting">
        <label for="session-cookies">使用浏览器登录状态
          <input id="session-cookies" type="checkbox" :checked="cookieAccess"
            :disabled="requestingAccess" aria-describedby="session-help" @change="changePermission" />
        </label>
        <p id="session-help">对所有网站生效。本地引擎仅在任务内存中使用与所选网址匹配的 Cookie。</p>
      </div>
      <div class="storage">
        <span>浏览器存储占用 <b>{{ storageUsage == null ? '—' : bytes(storageUsage) }}</b></span>
        <button type="button" class="link" :disabled="busy || !failed.length" @click="runBatch('clearFailed')">
          <Trash2 aria-hidden="true" />清除失败记录及断点
        </button>
      </div>
      <aside>
        <strong><Zap /> 本地增强引擎 · {{ site.ready ? '已连接' : '未连接' }}</strong>
        <p v-if="site.ready">智能选择优先用本地引擎处理网页、HLS 和 DASH。</p>
        <p v-else>
          网页解析和 DASH 下载需安装本地引擎。打开 native 文件夹，Mac 运行 install.command，Windows 运行 install.cmd。
        </p>
        <button class="link" @click="scan"><RefreshCw :class="{ spin: scanning }" /> 重新检测</button>
      </aside>
      <p>文件保存在下载目录的 StreamCatch 文件夹中。</p>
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
            v-for="m in cards"
            :key="m.url"
            :data-url="m.url"
            :class="{ selected: selected.includes(m.url) }"
          >
            <input
              type="checkbox"
              :value="m.url"
              v-model="selected"
              :aria-label="'选择 ' + m.displayName"
              :disabled="blocked(m)"
            />
            <div class="thumb" :class="m.kind">
              <img v-if="m.poster" :src="m.poster" alt="" /><Layers
                v-else-if="['HLS', 'DASH'].includes(m.kind)"
              /><Film v-else /><time v-if="m.duration">{{ clock(m.duration) }}</time>
            </div>
            <div class="info">
              <form v-if="editing === m.url" class="rename" @submit.prevent="saveName()"
                @keydown.esc.stop.prevent="closeEditor">
                <label for="rename-input">文件名</label>
                <input id="rename-input" v-select-name v-model="draft" type="text" name="filename"
                  required maxlength="150" enterkeyhint="done" :aria-invalid="invalidName"
                  :aria-describedby="invalidName ? 'name-error' : undefined"
                  @invalid="invalidName = true" @input="invalidName = false" />
                <button type="submit" aria-label="确认改名" :disabled="busy"><Check aria-hidden="true" /></button>
                <button type="button" aria-label="取消改名" @click="closeEditor"><X aria-hidden="true" /></button>
                <p v-if="invalidName" id="name-error" class="err">请输入有效的文件名</p>
              </form>
              <div v-else class="card-name">
                <strong class="ellipsis">{{ m.displayName }}</strong>
                <button class="edit-name" type="button" title="修改文件名" :aria-label="'修改文件名 ' + m.displayName"
                  @click="editName($event, m.url, m.displayName)"><Pencil aria-hidden="true" /></button>
              </div>
              <div class="meta">
                <b>{{ m.kind }}</b
                ><span v-if="m.height">{{ m.height }}p</span
                ><span v-if="m.size">{{ bytes(m.size) }}</span
                ><span v-if="blocked(m)">需本地引擎</span>
              </div>
              <button v-if="editing === m.url && m.customName" type="button" class="link reset-name"
                :disabled="busy" @click="saveName(true)">恢复默认名称</button>
              <span v-else class="ellipsis source" :title="m.url">{{ hostname(m.url) }}{{ m.original ? ' / ' + m.original : '' }}</span>
            </div>
            <button v-if="editing !== m.url" title="复制地址" @click="copy(m.url)"><Copy /></button>
            <button
              v-if="editing !== m.url"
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
            :disabled="busy || !!editing || !available.length"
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
          <div v-if="screen === 1 && list.length" role="group" aria-label="队列操作">
            <button type="button" :disabled="busy || !canPause" @click="runBatch('pauseAll')">
              <Pause aria-hidden="true" />全部暂停
            </button>
            <button type="button" class="link" :disabled="busy || !canResume" @click="runBatch('resumeAll')">
              <Play aria-hidden="true" />全部继续
            </button>
          </div>
          <div v-else-if="screen === 2 && list.length" role="group" aria-label="历史记录操作">
            <button v-if="failed.length" type="button" class="link" :disabled="busy" @click="runBatch('retryAll')">
              <RefreshCw aria-hidden="true" />重试全部失败
            </button>
            <button type="button" :disabled="busy" @click="runBatch('clear')">
              <Trash2 aria-hidden="true" />清空记录{{ failed.length ? '及断点' : '' }}
            </button>
          </div>
        </section>
        <section v-if="list.length" class="rows">
          <article v-for="t in list" :key="t.id" class="task">
            <div class="file" :class="t.state">
              <CircleCheck v-if="t.state === 'done'" /><CircleAlert
                v-else-if="t.error"
              /><ArrowDownToLine v-else />
            </div>
            <div class="info">
              <strong class="ellipsis" :title="t.filename || t.title">{{ taskName(t) }}</strong>
              <div class="meta">
                <span>{{ t.clearing ? '断点待清理' : labels[t.state] }}</span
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
              <p v-if="t.clearing && t.engine === 'native'">本地引擎连接后自动清理</p>
              <p class="err" v-else-if="t.error && !t.clearing">{{ t.error }}</p>
            </div>
            <button
              v-if="t.state === 'done'"
              title="在文件夹中显示"
              @click="command('show', { id: t.id })"
            >
              <FolderOpen />
            </button>
            <button
              v-if="taskActions[t.state] && !t.clearing"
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
    <div role="status">{{ notice }}</div>
  </main>
</template>
