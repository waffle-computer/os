import { afterAll, expect, test } from 'bun:test'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type RequestListener,
  type Server,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Connect, Plugin } from 'vite'
import { preview } from '../../scripts/preview-server'
import {
  CLEAR_SITE_DATA_METHOD,
  CLEAR_SITE_DATA_PATH,
  CLEAR_STORAGE,
} from '../../src/session/site-data-contract'
import config from '../../vite.config'

const SITE_SERVERS = 'waffle-site-servers'
const HOST = '127.0.0.1'
const OK = 200
const FORBIDDEN = 403
const NOT_FOUND = 404
const NOT_ALLOWED = 405
const closers: (() => Promise<unknown>)[] = []

afterAll(async () => {
  for (const close of closers) await close()
})

async function stagedServer(): Promise<number> {
  const root = await mkdtemp(join(tmpdir(), 'waffle-clear-site-data-'))
  await mkdir(join(root, 'dist'))
  await writeFile(join(root, 'dist', 'index.html'), '<!doctype html>')
  const server = preview(join(root, 'dist'), 0)
  closers.push(
    () => server.stop(true),
    () => rm(root, { recursive: true }),
  )
  return server.port!
}

type Hook = 'configureServer' | 'configurePreviewServer'

function serve(routes: readonly Connect.NextHandleFunction[]): RequestListener {
  return (request, response) => {
    let index = 0
    const next = (): void => {
      const route = routes[index++]
      if (!route) return void response.writeHead(NOT_FOUND).end()
      route(request, response, next)
    }
    next()
  }
}

/** The routes one of Vite's servers gets from the config, before any file is served. */
async function viteServer(hook: Hook): Promise<number> {
  const plugin = (config.plugins as Plugin[]).find(({ name }) => name === SITE_SERVERS)!
  const routes: Connect.NextHandleFunction[] = []
  const middlewares = { use: (route: Connect.NextHandleFunction) => routes.push(route) }
  const configure = plugin[hook] as unknown as (server: { middlewares: object }) => void
  configure({ middlewares })
  const server: Server = createServer(serve(routes))
  server.listen(0, HOST)
  await once(server, 'listening')
  closers.push(() => new Promise((resolve) => server.close(resolve)))
  return (server.address() as AddressInfo).port
}

interface Answer {
  readonly status: number
  readonly headers: IncomingHttpHeaders
}

/** Not `fetch`: every header, `Sec-Fetch-Site` too, is exactly what the test says. */
function send(
  port: number,
  method: string,
  headers: Record<string, string>,
  path = CLEAR_SITE_DATA_PATH,
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: HOST, port, path, method, headers }, (response) => {
      response.resume()
      response.on('end', () =>
        resolve({ status: response.statusCode ?? 0, headers: response.headers }),
      )
    })
    request.on('error', reject)
    request.end()
  })
}

const OWN = { 'Sec-Fetch-Site': 'same-origin' }

for (const [name, start] of [
  ['staged preview', stagedServer],
  ['development', () => viteServer('configureServer')],
  ['built preview', () => viteServer('configurePreviewServer')],
] as const) {
  test(`the ${name} server clears the site's data for its own page, also behind an HTTPS proxy`, async () => {
    const port = await start()
    for (const headers of [OWN, { ...OWN, Origin: 'https://waffle.example' }]) {
      const answer = await send(port, CLEAR_SITE_DATA_METHOD, headers)
      expect(answer.status).toBe(OK)
      expect(answer.headers['clear-site-data']).toBe(CLEAR_STORAGE)
      expect(answer.headers['cache-control']).toBe('no-store')
      expect(answer.headers['cross-origin-resource-policy']).toBe('same-origin')
    }
  })

  test(`the ${name} server refuses every other request to clear, without the header`, async () => {
    const port = await start()
    const origin = `http://${HOST}:${port}`
    const refused: readonly Record<string, string>[] = [
      {},
      { Origin: origin },
      { Origin: origin, Referer: `${origin}/` },
      { 'Sec-Fetch-Site': '' },
      { 'Sec-Fetch-Site': 'none' },
      { 'Sec-Fetch-Site': 'same-site' },
      { 'Sec-Fetch-Site': 'cross-site' },
      { 'Sec-Fetch-Site': 'same-origin, cross-site' },
    ]
    for (const headers of refused) {
      const answer = await send(port, CLEAR_SITE_DATA_METHOD, headers)
      expect(answer.status).toBe(FORBIDDEN)
      expect(answer.headers['clear-site-data']).toBeUndefined()
    }
    for (const method of ['GET', 'HEAD', 'PUT', 'DELETE', 'OPTIONS']) {
      const answer = await send(port, method, OWN)
      expect(answer.status).toBe(NOT_ALLOWED)
      expect(answer.headers.allow).toBe(CLEAR_SITE_DATA_METHOD)
      expect(answer.headers['clear-site-data']).toBeUndefined()
    }
    for (const path of ['/', `${CLEAR_SITE_DATA_PATH}/`, `/x${CLEAR_SITE_DATA_PATH}`]) {
      const answer = await send(port, CLEAR_SITE_DATA_METHOD, OWN, path)
      expect(answer.headers['clear-site-data']).toBeUndefined()
    }
  })
}
