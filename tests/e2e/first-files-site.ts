import { expect } from '@playwright/test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { BUILD_HEADER, BUILD_META } from '../../scripts/preview-contract'
import { FIRST_FILES_ID } from '../../src/early/contract'
import { listen } from './local-server'

export const ENTRY = /^\/assets\/index-[\w-]{8}\.js$/
const ASSETS = '/assets/'
/** What every start loads with the document itself. */
const DOCUMENT_ASSETS = /^\/assets\/(?:index-[\w-]{8}\.(?:js|css)|jetbrains-mono-[\w-]+\.woff2)$/
const LIST = new RegExp(`<script type="application/json" id="${FIRST_FILES_ID}">[^]*?</script>`)
const BUILD = 'a'.repeat(64)
const NEXT_BUILD = 'b'.repeat(64)
const MISSING = 404

/** What the server does with a request instead of answering it from the build. */
type Reply = (response: ServerResponse) => void

/** A failure that says nothing about the build. */
export const refuse =
  (status: number): Reply =>
  (response) =>
    void response.writeHead(status).end()
/** The file is gone, because the server has another build by now. */
export const gone: Reply = (response) =>
  void response.writeHead(MISSING, { [BUILD_HEADER]: NEXT_BUILD }).end()
/** No answer comes, and the connection stays open. */
export const silence: Reply = () => {}

interface Override {
  readonly path: RegExp
  readonly reply: Reply
  /** Only for a request that a browser makes for this purpose, as `Sec-Fetch-Dest` says it. */
  readonly purpose?: string
}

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
  const overrides = new Set<Override>()
  const holds = new Map<RegExp, Promise<void>>()

  async function serve(request: IncomingMessage, response: ServerResponse) {
    const path = request.url ?? '/'
    if (path.startsWith(ASSETS) && !DOCUMENT_ASSETS.test(path))
      downloads.set(path, (downloads.get(path) ?? 0) + 1)
    const purpose = request.headers['sec-fetch-dest']
    const override = Array.from(overrides).find(
      (rule) => rule.path.test(path) && (rule.purpose ?? purpose) === purpose,
    )
    if (override) return override.reply(response)
    const held = Array.from(holds).filter(([pattern]) => pattern.test(path))
    await Promise.all(held.map(([, released]) => released))
    const answer = await fetch(upstream + path, { method: request.method })
    const headers = headersOf(answer)
    const body = Buffer.from(await answer.arrayBuffer())
    if (!headers['content-type']?.startsWith('text/html')) {
      response.writeHead(answer.status, headers).end(body)
      return
    }
    const html = body
      .toString()
      .replace('<title>', `<meta name="${BUILD_META}" content="${BUILD}"><title>`)
    assert.match(html, LIST)
    const page = names ? html : html.replace(LIST, '')
    response.writeHead(answer.status, headers).end(page)
  }

  const server = createServer((request, response) => {
    void serve(request, response).catch(() => response.destroy())
  })
  const { origin, close } = await listen(server)
  return {
    origin,
    /** How often the server handed out each file. */
    downloads: downloads as ReadonlyMap<string, number>,
    /** Treats requests for `path` in another way until the function that it returns is called. */
    override(path: RegExp, reply: Reply, purpose?: string) {
      const rule = { path, reply, purpose }
      overrides.add(rule)
      return () => void overrides.delete(rule)
    },
    /** Answers requests for `path` only once the function that it returns is called. */
    hold(path: RegExp) {
      const gate = Promise.withResolvers<void>()
      holds.set(path, gate.promise)
      return gate.resolve
    },
    /** Settles once a browser has asked for a file that matches `path`. */
    async requested(path: RegExp) {
      const asked = () => Array.from(downloads.keys()).some((file) => path.test(file))
      await expect.poll(asked).toBe(true)
    },
    async [Symbol.asyncDispose]() {
      await close()
    },
  }
}
