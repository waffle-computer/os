import { expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { createServer, type DevEnvironment } from 'vite'
import { ghosttyDev } from '../../scripts/worker-bundles'

const RENDER = '/node_modules/ghostty-webgpu/dist/render/'
const CANVAS = RENDER + 'canvas/renderer.js'
const GPU = [RENDER + 'webgl/', RENDER + 'webgpu/']
const PIXELS = [RENDER + 'pixels/kernel.js', RENDER + 'pixels/stamp-target.js']
const transpiler = new Bun.Transpiler({ loader: 'js' })

async function graph(client: DevEnvironment, root: string) {
  const required = new Set([root, CANVAS])
  const lazy = new Set<string>()
  for (const path of required) {
    const script = await client.transformRequest(path)
    if (!script) throw new Error('Missing Ghostty module ' + path)
    const { imports } = transpiler.scan(script.code)
    for (const entry of imports) {
      if (entry.kind === 'dynamic-import') lazy.add(entry.path)
      else required.add(entry.path)
    }
  }
  return { required, lazy }
}

test('unbundled Ghostty keeps both GPU renderers behind dynamic imports', async () => {
  const server = await createServer({
    configFile: false,
    plugins: [ghosttyDev()],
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
    const client = server.environments.client
    const importer = resolve('src/terminal/terminal.ts')
    const entry = await client.pluginContainer.resolveId('ghostty-webgpu', importer)
    if (!entry) throw new Error('Missing Ghostty entry')
    const { required, lazy } = await graph(client, entry.id)
    expect(lazy.has(CANVAS)).toBe(true)
    for (const prefix of GPU) expect(lazy.has(prefix + 'renderer.js')).toBe(true)
    const forbidden = GPU.concat(PIXELS)
    const eager = Array.from(required).filter((url) =>
      forbidden.some((path) => url.startsWith(path)),
    )
    expect(eager).toEqual([])
  } finally {
    await server.close()
  }
})
