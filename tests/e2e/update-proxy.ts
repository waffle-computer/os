import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import {
  createServer,
  request as forward,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http'
import { once } from 'node:events'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { loaderAssets, networkDependency, wafflifyLoader } from '../required-assets'
import { capped } from './settle'
import { prepareStages } from './update-build'

interface Origins {
  readonly a: string
  readonly b: string
  readonly retained: string
}

export async function startServers() {
  const root = await prepareStages()
  const child = spawn('bun', ['tests/e2e/update-servers.ts'], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, HOST: '127.0.0.1' },
  })
  const exited = once(child, 'exit')
  const stop = async () => {
    child.stdin.end()
    await exited
  }
  try {
    const lines = createInterface({ input: child.stdout })
    const first = await lines[Symbol.asyncIterator]().next()
    assert(!first.done, 'Update servers exited before startup')
    const origins = JSON.parse(first.value) as Origins
    return { root, origins, stop }
  } catch (error) {
    await stop()
    throw error
  }
}

export const Scenario = {
  Expire: 'expire',
  Retain: 'retain',
  Gateway: 'gateway',
  Interrupted: 'interrupted',
  Evaluate: 'evaluate',
  Stale: 'stale',
  Live: 'live',
  Ignore: 'ignore',
  Isolated: 'isolated',
  /** The console's emulator is gone too, and the page learns that before it hears about the target. */
  ConsoleFirst: 'console-first',
} as const
export type Scenario = (typeof Scenario)[keyof typeof Scenario]
type Stages = Awaited<ReturnType<typeof startServers>>
const STATUS = { ok: 200, gateway: 502 }
const PREFIX = '/assets/'
const HEAD = 'HEAD'
const EMULATOR = /^ghostty-vt-[\w-]{8}\.wasm$/
const REQUEST_CAP_MS = 90_000
/** Files whose names the bundler picks. Every other target is found by the name of its file. */
export const Target = { Wafflify: 'wafflify', NetworkDependency: 'network dependency' } as const

function asset(root: string, name: string) {
  if (name === Target.Wafflify) return wafflifyLoader(join(root, 'a/dist'))
  if (name === Target.NetworkDependency) return networkDependency(join(root, 'a/dist'))
  const ext = name === 'style' ? 'css' : 'js'
  const stem = name === 'style' ? 'mode' : name
  const files = readdirSync(join(root, 'a/dist/assets'))
  const matches = files.filter((file) =>
    new RegExp('^' + stem + '-[\\w-]{8}\\.' + ext + '$').test(file),
  )
  assert.equal(matches.length, 1, name)
  return PREFIX + matches[0]
}

/** The console's emulator, which the page downloads while it imports the session. */
function emulatorAsset(root: string) {
  const matches = readdirSync(join(root, 'a/dist/assets')).filter((file) => EMULATOR.test(file))
  assert.equal(matches.length, 1, 'emulator')
  return PREFIX + matches[0]
}

function evaluate(path: string) {
  return `await new Promise(resolve=>{
    const link=document.createElement('link')
    link.rel='modulepreload'
    link.href='${path}'
    link.onerror=resolve
    document.head.append(link)
  })
  throw new TypeError('Evaluation failed')
  `
}

function intercept(
  reply: IncomingMessage,
  response: ServerResponse,
  script: string,
  preload: boolean,
) {
  const chunks: Buffer[] = []
  reply.on('data', (chunk: Buffer) => chunks.push(chunk))
  reply.on('end', () => {
    const text = Buffer.concat(chunks).toString()
    const body = preload
      ? text.replace('<title>', `<link rel="modulepreload" href="${script}"><title>`)
      : evaluate(script) + text
    response.writeHead(STATUS.ok, { ...reply.headers, 'content-length': Buffer.byteLength(body) })
    response.end(body)
  })
}

async function interrupt(
  reply: ServerResponse,
  upstream: IncomingMessage,
  wait: () => Promise<void>,
) {
  const chunks: Buffer[] = []
  for await (const chunk of upstream) chunks.push(chunk as Buffer)
  const content = Buffer.concat(chunks)
  reply.writeHead(STATUS.ok, {
    'content-type': 'text/javascript',
    'content-length': content.length,
  })
  reply.write(content.subarray(0, content.length / 2))
  await wait()
  reply.destroy()
}

/** Hold an old request until cutover. Every real miss and its HEAD come from a staged server. */
export async function switchSite(
  stages: Stages,
  name: string,
  scenario: Scenario = Scenario.Expire,
) {
  const { root, origins } = stages
  const target = asset(root, name)
  if (scenario !== Scenario.Live) {
    const next = readdirSync(join(root, 'b/dist/assets'))
    assert(!next.includes(target.slice(PREFIX.length)), `Unchanged test target: ${target}`)
  }
  const network = asset(root, 'runtime')
  const emulator = emulatorAsset(root)
  const consoleFirst = scenario === Scenario.ConsoleFirst
  const live = scenario === Scenario.Live
  const old = live ? origins.b : origins.a
  const retained = [Scenario.Retain, Scenario.Gateway, Scenario.Interrupted].some(
    (s) => s === scenario,
  )
  const next = retained ? origins.retained : origins.b
  const destination = live ? origins.a : next
  const requests: { method?: string; path: string; status: number }[] = []
  let switched = false
  let documents = 0
  const arrived = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  const answered = Promise.withResolvers<void>()
  if (!consoleFirst) answered.resolve()
  const wait = () => {
    arrived.resolve()
    return released.promise
  }
  async function serve(request: IncomingMessage, response: ServerResponse) {
    const path = request.url ?? '/'
    const method = request.method
    const document = path.startsWith('/?') || path === '/'
    if (document) documents++
    const hit = live ? /(?:first|second)-live-/.test(path) : path === target
    const stale = scenario === Scenario.Stale && documents === 2
    const before = !switched || (stale && !hit)
    const replace = scenario === Scenario.Evaluate && path === network && before
    const ignore = scenario === Scenario.Ignore && document && before
    const cut = hit && scenario === Scenario.Interrupted && method !== HEAD
    const gateway = hit && scenario === Scenario.Gateway && method !== HEAD
    if (hit && !cut && !switched) await wait()
    if (consoleFirst && path === emulator) await released.promise
    if (hit) await answered.promise
    // In the isolated cases only the required target expires. Other cold edges still work.
    const isolate = scenario === Scenario.Isolated && documents === 1
    const useOld = cut || !switched || (!hit && (stale || isolate || scenario === Scenario.Ignore))
    const source = useOld ? old : destination
    const headers = { ...request.headers, 'accept-encoding': 'identity' }
    const upstream = forward(source + path, { method, headers }, (reply) => {
      const status = gateway ? STATUS.gateway : (reply.statusCode ?? STATUS.gateway)
      requests.push({ method, path, status })
      reply.on('error', () => response.destroy())
      if (gateway) {
        reply.resume()
        response.writeHead(status).end()
        return
      }
      if (cut) return void interrupt(response, reply, wait).catch(() => response.destroy())
      if (replace || ignore) return intercept(reply, response, target, ignore)
      response.writeHead(status, reply.headers)
      reply.pipe(response)
    })
    upstream.on('error', () => response.destroy())
    response.on('close', () => upstream.destroy())
    request.pipe(upstream)
  }
  const server = createServer((request, response) => {
    void serve(request, response).catch(() => response.destroy())
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address !== 'string')
  const origin = 'http://127.0.0.1:' + address.port
  const html = readFileSync(join(root, 'a/dist/index.html'), 'utf8')
  const required = html.match(/name="waffle-required-network" content="([^"]+)"/)?.[1]?.split(' ')
  return {
    origin,
    target,
    loader: loaderAssets(join(root, 'a/dist'), target),
    requests,
    required,
    network,
    emulator,
    /** In the console-first case, answer the requests for the target. */
    answer: () => answered.resolve(),
    get documents() {
      return documents
    },
    async switch() {
      const hit = await capped(
        arrived.promise.then(() => true),
        REQUEST_CAP_MS,
        false,
      )
      assert(hit, `No request for ${target}. Requests: ${JSON.stringify(requests)}`)
      switched = true
      released.resolve()
    },
    async [Symbol.asyncDispose]() {
      released.resolve()
      answered.resolve()
      const closed = new Promise((resolve) => server.close(resolve))
      server.closeAllConnections()
      await closed
    },
  }
}
