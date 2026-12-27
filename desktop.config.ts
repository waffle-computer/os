import { waffle } from '@waffle-os/runtime/vite'
import { defineConfig } from 'vite'
import solid from '@solidjs/vite-plugin'
import tailwind from '@tailwindcss/vite'

export default defineConfig({
  root: 'desktop-preview',
  plugins: [waffle(), solid(), tailwind()],
  build: { outDir: '../dist/desktop', emptyOutDir: true },
})
