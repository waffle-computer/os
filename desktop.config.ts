import { waffle } from '@waffle-os/runtime/vite'
import { defineConfig } from 'vite'
import solid from '@solidjs/vite-plugin'
import tailwind from '@tailwindcss/vite'

export default defineConfig({
  root: 'desktop-preview',
  // Keep the HTTP diagnostics endpoint off. Only the Files smoke installs the browser bridge.
  plugins: [waffle(), solid({ diagnostics: false }), tailwind()],
})
