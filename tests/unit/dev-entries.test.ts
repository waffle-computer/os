import { expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { createServer, resolveConfig, type DevEnvironment, type Plugin } from 'vite'
import { devEntries } from '../../scripts/worker-bundles'

const RENDER = '/node_modules/ghostty-webgpu/dist/render/'
const CANVAS = RENDER + 'canvas/renderer.js'
const GPU = [RENDER + 'webgl/', RENDER + 'webgpu/']
const PIXELS = [RENDER + 'pixels/kernel.js', RENDER + 'pixels/stamp-target.js']
const DISPLAY =
  /\/(?:browser\/(?:display|gpu)\/|kernel\/page\/api\/windows\/|vfs\/worker\/read-rects-port\.)/
const transpiler = new Bun.Transpiler({ loader: 'js' })

async function graph(client: DevEnvironment, roots: readonly string[]) {
  const required = new Set(roots)
  const lazy = new Set<string>()
  for (const path of required) {
    const script = await client.transformRequest(path)
    if (!script) throw new Error('Missing module ' + path)
    const { imports } = transpiler.scan(script.code)
    for (const entry of imports) {
      if (entry.kind === 'dynamic-import') lazy.add(entry.path)
      else required.add(entry.path)
    }
  }
  return { required, lazy }
}

async function withClient(check: (client: DevEnvironment) => Promise<void>, extra: Plugin[] = []) {
  const server = await createServer({
    configFile: false,
    plugins: [devEntries()].concat(extra),
    server: {
      middlewareMode: true,
      watch: null,
      ws: false,
      hmr: false,
      preTransformRequests: false,
    },
    optimizeDeps: { noDiscovery: true },
  })
  try {
    await check(server.environments.client)
  } finally {
    await server.close()
  }
}

async function entry(client: DevEnvironment, name: string, importer: string) {
  const root = await client.pluginContainer.resolveId(name, resolve(importer))
  if (!root) throw new Error('Missing package ' + name)
  const script = await client.transformRequest(root.id)
  if (!script) throw new Error('Missing development entry for ' + importer)
  return { id: root.id, names: transpiler.scan(script.code).exports.toSorted() }
}

test('unbundled Ghostty keeps both GPU renderers behind dynamic imports', () =>
  withClient(async (client) => {
    const view = await entry(client, 'ghostty-webgpu', 'src/terminal/terminal.ts')
    const keys = await entry(client, 'ghostty-webgpu', 'src/terminal/keys.ts')
    expect(view.names).toEqual(['Terminal'])
    expect(keys.names).toEqual(['keyLetter', 'terminalKeyCode'])
    const { required, lazy } = await graph(client, [view.id, keys.id, CANVAS])
    expect(lazy.has(CANVAS)).toBe(true)
    for (const prefix of GPU) expect(lazy.has(prefix + 'renderer.js')).toBe(true)
    const forbidden = GPU.concat(PIXELS)
    const eager = Array.from(required).filter((url) =>
      forbidden.some((path) => url.startsWith(path)),
    )
    expect(eager).toEqual([])
  }))

test('the session loads the real runtime entry points without display or rectangle clients', () =>
  withClient(async (client) => {
    const runtime = await entry(client, '@waffle-os/runtime', 'src/session/browser.ts')
    expect(runtime.names).toEqual(['createRuntime', 'probeRuntimeSupport', 'runtimeAvailability'])
    const { required } = await graph(client, [runtime.id])
    expect(Array.from(required).filter((path) => DISPLAY.test(path))).toEqual([])
  }))

test('production uses the original package roots', async () => {
  const plugin = devEntries()
  const config = await resolveConfig({ configFile: false, plugins: [plugin] }, 'build')
  expect(config.plugins.some((item) => item.name === plugin.name)).toBe(false)
})

test('Vite versions stay on the resolved IDs while reading the source from disk', async () => {
  const version = '?v=abc123'
  const seen = new Set<string>()
  const versioned: Plugin = {
    name: 'version-package-roots',
    enforce: 'pre',
    async resolveId(source, importer) {
      if (importer?.endsWith(version)) seen.add(importer)
      if (source !== 'ghostty-webgpu' && source !== '@waffle-os/runtime') return
      const root = await this.resolve(source)
      if (root) return { ...root, id: root.id + version }
    },
  }
  await withClient(
    async (client) => {
      const view = await entry(client, 'ghostty-webgpu', 'src/terminal/terminal.ts?v=edit#latest')
      const runtime = await entry(client, '@waffle-os/runtime', 'src/session/browser.ts#latest')
      expect(runtime.names).toContain('createRuntime')
      expect(view.names).toEqual(['Terminal'])
      expect(Array.from(seen)).toContainEqual(expect.stringContaining('/dist/index.js' + version))
    },
    [versioned],
  )
})
