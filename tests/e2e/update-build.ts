import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect } from '@playwright/test'
import { build, type Plugin } from 'vite'
import { stagePreview } from '../../scripts/stage-preview'
import { META_PREFIX } from '../../scripts/update-contract'

const STAGE_TIMEOUT = 180_000
const LIVE = ['first-live', 'second-live']
const SHARED = 'virtual:live-dependency'

/** Two cold imports in B, each with a static dependency so Vite emits its modulepreload. */
function liveImports(): Plugin {
  return {
    name: 'test-live-imports',
    enforce: 'pre',
    resolveId(id) {
      if (id === SHARED || LIVE.includes(id)) return '\0' + id
    },
    load(id) {
      if (id === '\0' + SHARED) return 'export const value = Date.now()'
      const match = LIVE.find((name) => id === '\0' + name)
      if (match) return `import {value} from "${SHARED}"; export const label = value + "${match}"`
    },
    transform(code, id) {
      if (!id.endsWith('/src/ui/page-host.ts')) return
      const anchor = 'bindLiveConfirmations(session, this.#bar)'
      assert.equal(code.split(anchor).length, 2)
      const imports = LIVE.map(
        (name) => `
        window.addEventListener("${name}", async () => {
          const generation = this.#compositorGeneration
          try {
            await requiredLoad("${name}", () => import("${name}"))
          } catch (failure) {
            await this.#liveFailure(session, generation, failure)
          }
        }, {once:true})`,
      )
      const withProbes = code.replace(anchor, [anchor].concat(imports).join(';'))
      return `import { requiredLoad } from '../update/load'\n${withProbes}`
    },
    transformIndexHtml: {
      order: 'post',
      handler(_, { bundle }) {
        return LIVE.map((name) => {
          const entry = Object.values(bundle!).find(
            (item) => item.type === 'chunk' && item.facadeModuleId === '\0' + name,
          )
          assert(entry)
          return { tag: 'meta', attrs: { name: META_PREFIX + name, content: '/' + entry.fileName } }
        })
      },
    },
  }
}

async function buildStages(root: string) {
  const sourceDir = join(root, 'build')
  await build({
    plugins: [liveImports()],
    logLevel: 'warn',
    build: {
      outDir: sourceDir,
      rolldownOptions: {
        output: {
          chunkFileNames: 'assets/[name]-next-[hash].js',
          entryFileNames: 'assets/[name]-next-[hash].js',
          assetFileNames: 'assets/[name]-next-[hash][extname]',
        },
      },
    },
    worker: { rolldownOptions: { output: { entryFileNames: 'assets/[name]-next-[hash].js' } } },
  })
  const a = join(root, 'a')
  await stagePreview({ sourceDir: 'dist', target: a })
  await stagePreview({ sourceDir, target: join(root, 'retained'), previous: a })
  await stagePreview({ sourceDir, target: join(root, 'b') })
}

/** Workers share the same immutable stages, even across engines and worker replacement. */
export async function prepareStages() {
  const root = process.env.WAFFLE_UPDATE_DIR!
  const done = join(root, 'built')
  if (mkdirSync(join(root, 'building'), { recursive: true })) {
    try {
      await buildStages(root)
      writeFileSync(done, '')
    } catch (error) {
      writeFileSync(done, String(error))
      throw error
    }
  }
  await expect.poll(() => existsSync(done), { timeout: STAGE_TIMEOUT }).toBe(true)
  assert.equal(readFileSync(done, 'utf8'), '')
  return root
}
