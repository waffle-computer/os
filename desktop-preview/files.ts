import { createRuntime } from '@waffle-os/runtime'
import { FilesModel } from '../src/desktop/files/model'
import { desktopFiles, HOME_PATH } from '../src/session/home/files'
import { HOME_ENTRY } from '../src/session/home/initialize'

const HOME = '/' + HOME_ENTRY
const PROJECT = 'Projects/waffle-os'
const folders = [
  'Documents',
  'Downloads',
  'Pictures',
  'Scripts',
  'Projects/kernel',
  'Projects/bun-wasm',
  'Projects/workbench',
  'Projects/hotkeys',
  PROJECT + '/docs/architecture',
  PROJECT + '/tests',
  PROJECT + '/tools',
].concat(
  ['bootloader', 'compositor', 'session', 'terminal', 'ui', 'wm/engine', 'wm/view'].map(
    (name) => PROJECT + '/src/' + name,
  ),
)

const homeFiles = {
  '.bashrc': 'export EDITOR=vi\nalias ll="ls -lah"\n',
  'notes.md':
    '# This week\n\n- Test the phone switcher\n- Try a second workspace\n- Check the terminal font\n',
  'Documents/shortcuts.md':
    '# Desktop shortcuts\n\nOpen the command bar with Alt + Shift + K or Command + P on Mac.\n',
  'Documents/meeting.md':
    '# Design review\n\nBring the keyboard and the small phone. Try opening two terminals side by side.\n',
  'Downloads/example.json': '{ "layout": "floating" }\n',
  'Scripts/check.sh': '#!/bin/sh\nset -e\nbun run check\nbun test\n',
  'Scripts/dev.sh': '#!/bin/sh\ncd ~/Projects/waffle-os && bun run dev\n',
}
const projectFiles = {
  'README.md':
    '# Waffle OS\n\nA Unix-like system in a browser tab.\n\n## Development\n\nbun install --frozen-lockfile\nbun run build\nbun run test\n',
  'index.html':
    '<!doctype html>\n<html lang="en">\n  <body>\n    <main id="app"></main>\n  </body>\n</html>\n',
  'package.json':
    '{\n  "name": "waffle-os",\n  "private": true,\n  "type": "module",\n  "scripts": { "dev": "vite", "build": "vite build", "test": "bun test" }\n}\n',
  'tsconfig.json':
    '{\n  "compilerOptions": {\n    "strict": true,\n    "target": "esnext"\n  }\n}\n',
  'bun.lock': '{\n  "lockfileVersion": 1,\n  "workspaces": { "": { "name": "waffle-os" } }\n}\n',
  'vite.config.ts':
    "import { defineConfig } from 'vite'\nimport { waffle } from '@waffle-os/runtime/vite'\n\nexport default defineConfig({ plugins: [waffle()] })\n",
  'docs/composition.md':
    '# Desktop\n\nEach window belongs to one workspace. Files and Terminal share a home directory.\n',
  'src/main.ts': `import { createSession } from './session'
import { mountDesktop } from './ui'
import type { LayoutMode } from './wm'

async function start(layout: LayoutMode) {
  const session = await createSession()
  const desktop = mountDesktop(document.querySelector('#app'), { session, layout })
  await session.start()
  desktop.openTerminal()
  return () => desktop.dispose()
}

start('floating')
`,
  'src/style.css': 'body {\n  margin: 0;\n  color: var(--fg);\n  background: var(--bg);\n}\n',
  'src/tokens.css': ':root {\n  --fg: #c0caf5;\n  --bg: #1a1b26;\n}\n',
  'src/wm/contract.ts': "export type LayoutMode = 'floating' | 'tiling' | 'scrolling'\n",
  'src/wm/index.ts': "export type { LayoutMode } from './contract'\n",
  'tests/desktop.spec.ts':
    "import { test, expect } from '@playwright/test'\n\ntest('starts a terminal', async ({ page }) => {\n  await expect(page.getByText('Terminal')).toBeVisible()\n})\n",
  'tools/build.ts': "import { build } from 'vite'\n\nawait build()\n",
}

export async function createPreviewFiles() {
  const runtime = createRuntime({ filesystem: { storage: 'memory' } })
  const fs = runtime.filesystem
  try {
    await fs.ready()
    for (const dir of folders) await fs.mkdirp(HOME + '/' + dir)
    for (const [name, text] of Object.entries(homeFiles)) {
      await fs.writeFile(HOME + '/' + name, text, { exclusive: true })
    }
    for (const [name, text] of Object.entries(projectFiles)) {
      await fs.writeFile(HOME + '/' + PROJECT + '/' + name, text, { exclusive: true })
    }
    const files = await FilesModel.create(await desktopFiles(fs, HOME), HOME_PATH + '/' + PROJECT)
    return {
      files,
      async dispose() {
        try {
          await files.dispose()
        } finally {
          await runtime.dispose()
        }
      },
    }
  } catch (error) {
    await runtime.dispose()
    throw error
  }
}
