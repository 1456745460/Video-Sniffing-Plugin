async function root() {
  const storage = await navigator.storage.getDirectory()
  return storage.getDirectoryHandle('streamcatch', { create: true })
}

export async function discard(id) {
  try {
    await (await root()).removeEntry(id, { recursive: true })
  } catch (error) {
    if (error.name !== 'NotFoundError') throw error
  }
}

export async function checkpoint(id) {
  const directory = await (await root()).getDirectoryHandle(id, { create: true })
  const open = (name) => directory.getFileHandle(name, { create: true })
  async function read(name) {
    try {
      const handle = await directory.getFileHandle(name)
      const file = await handle.getFile()
      if (file.size) return file
    } catch (error) {
      if (error.name !== 'NotFoundError') throw error
    }
  }

  // createWritable 在 close 时才替换文件，进程中断不会留下半个已完成分片。
  async function write(name, data) {
    const writer = await (await open(name)).createWritable()
    try {
      await writer.write(data)
      await writer.close()
    } catch (error) {
      await writer.abort().catch(() => {})
      throw error
    }
  }

  async function select(source, force = false) {
    const key = await fingerprint(JSON.stringify(source, identity))
    const marker = await read('source')
    const previous = await marker?.text()
    if (!force && previous === key) return true
    if (!force && previous) {
      // 旧版保存的是包含签名的摘要。首次恢复时兼容原标识。
      const legacy = JSON.stringify(source, (_, v) => typeof v === 'bigint' ? String(v) : v)
      if (previous === (await fingerprint(legacy))) {
        await write('source', key)
        return true
      }
    }
    // 清理完旧版本才提交新标识，防止中途退出后混用不同版本的块。
    for await (const name of directory.keys()) await directory.removeEntry(name)
    await write('source', key)
    return false
  }

  async function inventory() {
    const sizes = new Map()
    for await (const [name, handle] of directory.entries()) {
      if (!/^(video|audio|block)-\d+$/.test(name)) continue
      const { size } = await handle.getFile()
      if (size) sizes.set(name, size)
    }
    return sizes
  }

  return { open, read, write, select, inventory }
}

// 只在同一任务内部比较清单。保留路径、内容/画质参数、密钥地址、IV、序号和字节范围。
const signature = /^(?:token|sig|signature|expires|exp|auth_key|hdnts|hdnea|policy|key-pair-id|x-amz-(?:signature|date|expires|credential|security-token))$/i

function identity(_, value) {
  if (typeof value === 'bigint') return String(value)
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value) || !value.includes('?')) return value
  const url = new URL(value)
  for (const name of [...url.searchParams.keys()]) {
    if (signature.test(name)) url.searchParams.delete(name)
  }
  return url.href
}

async function fingerprint(json) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(json))
  return Array.from(new Uint8Array(digest)).join('-')
}

export async function checkSpace(required) {
  if (!(required > 0) || !navigator.storage?.estimate) return
  const estimate = await navigator.storage.estimate().catch(() => null)
  if (estimate && required > estimate.quota - estimate.usage) {
    throw new DOMException('浏览器暂存空间不足，请清理失败任务断点或释放磁盘空间', 'QuotaExceededError')
  }
}
