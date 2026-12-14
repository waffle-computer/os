import { realpath, stat } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { join, sep } from 'node:path'

const isolation = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
}
const Status = { Missing: 404, NotModified: 304, Unsupported: 405, Error: 500 } as const
const DEFAULT_PORT = 4173
const missing = () => new Response(null, { status: Status.Missing, headers: isolation })

export function cacheControl(path: string) {
  return path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache'
}

async function serveFile(root: string, request: Request) {
  if (request.method !== 'GET' && request.method !== 'HEAD')
    return new Response(null, { status: Status.Unsupported, headers: isolation })
  try {
    const path = decodeURIComponent(new URL(request.url).pathname)
    if (path.includes('\\') || path.split('/').includes('..')) return missing()
    const file = await realpath(join(root, path === '/' ? 'index.html' : path))
    if (!file.startsWith(root + sep)) return missing()
    const info = await stat(file)
    if (!info.isFile()) return missing()

    const etag = `W/"${info.size}-${info.mtimeMs}"`
    const headers = { ...isolation, ETag: etag, 'Cache-Control': cacheControl(path) }
    if (request.headers.get('If-None-Match') === etag)
      return new Response(null, { status: Status.NotModified, headers })
    const body = Bun.file(file)
    return new Response(body, {
      headers: {
        ...headers,
        'Content-Type': path.endsWith('.tgz') ? 'application/octet-stream' : body.type,
      },
    })
  } catch {
    return missing()
  }
}

export function preview(directory: string, port = Number(process.env.PORT ?? DEFAULT_PORT)) {
  const root = realpathSync(directory)
  return Bun.serve({
    hostname: process.env.HOST ?? '127.0.0.1',
    port,
    fetch: (request) => serveFile(root, request),
    error: () => new Response(null, { status: Status.Error, headers: isolation }),
  })
}

if (import.meta.main) preview(join(import.meta.dir, 'dist'))
