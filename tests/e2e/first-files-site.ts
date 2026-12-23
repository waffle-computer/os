import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { listen } from './local-server'

const ENTRY = /^\/assets\/index-[\w-]{8}\.js$/
const ASSETS = '/assets/'
/** What every start loads with the document itself. */
const DOCUMENT_ASSETS = /^\/assets\/(?:index-[\w-]{8}\.(?:js|css)|jetbrains-mono-[\w-]+\.woff2)$/
/** The inline script right after the entry's tag is the one that names the first files. */
const NAMING_SCRIPT = /(<script type="module"[^>]*><\/script>)\s*<script>[^]*?<\/script>/

/**
 * Headers of the built page's answer, for a body that the server has decoded and may have changed.
 * `Vary: Origin` is Vite's own. With it a browser keeps one copy for a link and one for `fetch`.
 */
function headersOf(answer: Response): Record<string, string> {
  const headers = Object.fromEntries(answer.headers)
  for (const name of [
    'content-encoding',
    'content-length',
    'transfer-encoding',
    'connection',
    'vary',
  ])
    delete headers[name]
  return headers
}

/**
 * The built page behind a server that counts what it hands out. A browser's own request events do
 * not tell a download from an answer out of its cache, and intercepting them turns the cache off.
 */
export async function startFirstFilesSite(upstream: string, { names = true } = {}) {
  const downloads = new Map<string, number>()
  let entry = Promise.withResolvers<void>()
  entry.resolve()

  async function serve(request: IncomingMessage, response: ServerResponse) {
    const path = request.url ?? '/'
    if (ENTRY.test(path)) await entry.promise
    if (path.startsWith(ASSETS) && !DOCUMENT_ASSETS.test(path))
      downloads.set(path, (downloads.get(path) ?? 0) + 1)
    const answer = await fetch(upstream + path, { method: request.method })
    const headers = headersOf(answer)
    const body = Buffer.from(await answer.arrayBuffer())
    if (names || !headers['content-type']?.startsWith('text/html')) {
      response.writeHead(answer.status, headers).end(body)
      return
    }
    const html = body.toString()
    assert.match(html, NAMING_SCRIPT)
    response.writeHead(answer.status, headers).end(html.replace(NAMING_SCRIPT, '$1'))
  }

  const server = createServer((request, response) => {
    void serve(request, response).catch(() => response.destroy())
  })
  const { origin, close } = await listen(server)
  return {
    origin,
    /** How often the server handed out each file. */
    downloads: downloads as ReadonlyMap<string, number>,
    /** Keeps the page's own code from running until `releaseEntry`. */
    holdEntry: () => {
      entry = Promise.withResolvers<void>()
    },
    releaseEntry: () => entry.resolve(),
    async [Symbol.asyncDispose]() {
      entry.resolve()
      await close()
    },
  }
}
