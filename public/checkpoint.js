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

  async function select(source) {
    const json = JSON.stringify(source, (_, value) => typeof value === 'bigint' ? String(value) : value)
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(json))
    const key = Array.from(new Uint8Array(digest)).join('-')
    const previous = await read('source')
    if ((await previous?.text()) === key) return
    // 清理完旧版本才提交新标识，防止中途退出后混用不同版本的块。
    for await (const name of directory.keys()) await directory.removeEntry(name)
    await write('source', key)
  }

  return { open, read, write, select }
}
