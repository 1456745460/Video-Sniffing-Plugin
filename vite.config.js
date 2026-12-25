import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { readFileSync } from 'node:fs'

// MV3 离屏文档按需加载本地模块，扩展运行时无需访问外部脚本。
const mediaLibrary = {
  name: 'bundle-mediabunny',
  generateBundle() {
    this.emitFile({
      type: 'asset',
      fileName: 'mediabunny.mjs',
      source: readFileSync('node_modules/mediabunny/dist/bundles/mediabunny.min.mjs'),
    })
  },
}

export default defineConfig({ plugins: [vue(), mediaLibrary], base: './' })
