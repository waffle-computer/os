import { join } from 'node:path'
import type { preview } from '../../scripts/preview-server'

const servers: ReturnType<typeof preview>[] = []

async function serve(stage: string) {
  const root = join(process.env.WAFFLE_UPDATE_DIR!, stage)
  const bundled = (await import(join(root, 'server.ts'))) as { preview: typeof preview }
  const server = bundled.preview(join(root, 'dist'), 0)
  servers.push(server)
  return server.url.origin
}

try {
  const a = await serve('a')
  const b = await serve('b')
  const retained = await serve('retained')
  console.log(JSON.stringify({ a, b, retained }))
  // A failed worker closes the pipe too.
  await Bun.stdin.text()
} finally {
  for (const server of servers) await server.stop(true)
}
