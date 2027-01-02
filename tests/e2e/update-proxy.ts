import { SystemLoad } from '../../src/session/load'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readdirSync } from 'node:fs'
import {
  createServer,
  request as forward,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http'
import { once } from 'node:events'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PageLoad } from '../../scripts/update-contract'
import { loaderAssets, networkDependency, requiredAssets } from '../required-assets'
import { bootStyle, entry } from './boot-assets'
import { listen } from './local-server'
import { registerSingleRequestOrigin } from './navigation'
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
  /** The shared page throws, after a link to the target failed and another one loaded it. */
  Recovered: 'recovered',
  /** The same without the last link: the target loaded once and then failed. */
  LostAgain: 'lost-again',
  Stale: 'stale',
  Live: 'live',
  Ignore: 'ignore',
  Isolated: 'isolated',
  /**
   * The console's emulator cannot load, and the page learns that before it hears about the target.
   * The console's files stay, since one of them that is gone would prove the update first.
   */
  ConsoleFirst: 'console-first',
  /** Only the target expires, and the answer to the page's check of it waits. */
  SlowCheck: 'slow-check',
  /** As above, and the console fails on an emulator that is still there. */
  SlowSession: 'slow-session',
  /** The target answers 502 before it turns out to be gone. */
  GatewayExpired: 'gateway-expired',
  /** The target arrives broken, and is gone after that. */
  Corrupt: 'corrupt',
} as const
export type Scenario = (typeof Scenario)[keyof typeof Scenario]
type Stages = Awaited<ReturnType<typeof startServers>>
const STATUS = { ok: 200, gateway: 502 }
const PREFIX = '/assets/'
const HEAD = 'HEAD'
const REQUEST_CAP_MS = 90_000
/** Files whose names the bundler picks. Every other target is found by the name of its file. */
export const Target = {
  PageStyle: 'page style',
  SharedDependency: 'shared dependency',
  Canvas: 'canvas renderer',
  DesktopRenderer: 'Desktop-only renderer',
  MenuStyle: 'menu style',
  Network: 'network',
  NetworkDependency: 'network dependency',
  Emulator: 'emulator',
  Bridge: 'bridge',
  /** The emulator and its bridge. */
  Wasm: 'wasm',
  /** Desktop tries another backend if a renderer fails. */
  DesktopRenderers: 'Desktop renderers',
} as const

function assets(root: string, name: string): readonly string[] {
  if (name === Target.Wasm) return [asset(root, Target.Emulator), asset(root, Target.Bridge)]
  if (name !== Target.DesktopRenderers) return [asset(root, name)]
  const files = requiredAssets(join(root, 'a/dist'), PageLoad.DesktopTerminal)
  return files.filter((path) => path.endsWith('.js'))
}

/** The bundler can name a shared terminal chunk after any of its modules. */
function sharedDependency(dist: string): string {
  const session = requiredAssets(dist, PageLoad.Session)
  const firmware = requiredAssets(dist, PageLoad.Bootloader)
  const shell = requiredAssets(dist, PageLoad.Page).concat(requiredAssets(dist, PageLoad.Console))
  const shared = shell.find(
    (path) => path.endsWith('.js') && session.includes(path) && !firmware.includes(path),
  )
  assert(shared, 'No shared session dependency')
  return shared
}

function asset(root: string, name: string) {
  const dist = join(root, 'a/dist')
  if (name === Target.Emulator) return consoleWasm(root, 'ghostty-vt')
  if (name === Target.Bridge) return consoleWasm(root, 'bridge')
  if (name === Target.Network) return entry(SystemLoad.Network, dist)
  if (name === Target.NetworkDependency) return networkDependency(dist)
  if (name === Target.SharedDependency) return sharedDependency(dist)
  if (name === Target.PageStyle) return bootStyle(PageLoad.Page, dist)
  if (name === Target.MenuStyle) return bootStyle(PageLoad.Bootloader, dist)
  if (name === Target.Canvas) return entry(PageLoad.TextTerminal, dist)
  if (name === Target.DesktopRenderer) {
    const text = requiredAssets(dist, PageLoad.TextTerminal)
    const file = requiredAssets(dist, PageLoad.DesktopTerminal).find(
      (path) => path.endsWith('.js') && !text.includes(path),
    )
    assert(file, 'No Desktop-only renderer')
    return file
  }
  const owner = Object.values(PageLoad).find((value) => value === name)
  if (owner) return entry(owner, dist)
  const files = readdirSync(join(root, 'a/dist/assets'))
  const matches = files.filter((file) => new RegExp('^' + name + '-[\\w-]{8}\\.js$').test(file))
  assert.equal(matches.length, 1, name)
  return PREFIX + matches[0]
}

/** The console's Wasm files, which the page downloads while it imports the session. */
function consoleWasm(root: string, stem: string) {
  const files = requiredAssets(join(root, 'a/dist'), PageLoad.TextTerminal)
  const file = files.find((path) => path.startsWith(`${PREFIX}${stem}-`) && path.endsWith('.wasm'))
  assert(file, stem)
  return file
}

/** The browser refuses the wrong checksum, so this link fails whatever its cache holds. */
const WRONG_CHECKSUM = 'sha384-' + Buffer.alloc(48).toString('base64')

/**
 * Vite has loaded the stylesheet by the time this runs. A link to it then fails, another one may
 * load it again, and the code throws.
 */
function relink(path: string, recovers: boolean) {
  const link = (checksum: string) => `await new Promise(resolve=>{
    const link=document.createElement('link')
    link.rel='stylesheet'
    link.integrity='${checksum}'
    link.href='${path}'
    link.onload=link.onerror=resolve
    document.head.append(link)
  })
  `
  const links = link(WRONG_CHECKSUM) + (recovers ? link('') : '')
  return (text: string) => links + "throw new TypeError('Evaluation failed')\n" + text
}

function evaluate(path: string) {
  const prefix = `await new Promise(resolve=>{
    const link=document.createElement('link')
    link.rel='modulepreload'
    link.href='${path}'
    link.onerror=resolve
    document.head.append(link)
  })
  throw new TypeError('Evaluation failed')
  `
  return (text: string) => prefix + text
}

function preload(path: string) {
  const link = `<link rel="modulepreload" href="${path}">`
  return (text: string) => text.replace('<title>', link + '<title>')
}

function intercept(
  reply: IncomingMessage,
  response: ServerResponse,
  edit: (text: string) => string,
) {
  const chunks: Buffer[] = []
  reply.on('data', (chunk: Buffer) => chunks.push(chunk))
  reply.on('end', () => {
    const body = edit(Buffer.concat(chunks).toString())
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
    'content-type': upstream.headers['content-type'],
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
  const targets = assets(root, name)
  const [target = ''] = targets
  assert(target, name)
  if (scenario !== Scenario.Live) {
    const next = readdirSync(join(root, 'b/dist/assets'))
    const unchanged = targets.filter((path) => next.includes(path.slice(PREFIX.length)))
    assert.deepEqual(unchanged, [], 'Unchanged test targets')
  }
  const network = asset(root, Target.Network)
  const emulator = consoleWasm(root, 'ghostty-vt')
  const consoleFirst = scenario === Scenario.ConsoleFirst
  const dist = join(root, 'a/dist')
  const terminal = requiredAssets(dist, PageLoad.TextTerminal)
  const slowSession = scenario === Scenario.SlowSession
  const slowCheck = slowSession || scenario === Scenario.SlowCheck
  const relinked = scenario === Scenario.Recovered || scenario === Scenario.LostAgain
  const page = entry(PageLoad.Page, dist)
  const isolated =
    consoleFirst ||
    relinked ||
    slowCheck ||
    scenario === Scenario.Isolated ||
    scenario === Scenario.GatewayExpired ||
    scenario === Scenario.Corrupt
  const refused = scenario === Scenario.Gateway || scenario === Scenario.GatewayExpired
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
  if (!consoleFirst && !slowCheck) answered.resolve()
  const wait = () => {
    arrived.resolve()
    return released.promise
  }
  function editFor(path: string, document: boolean, before: boolean) {
    if (scenario === Scenario.Evaluate && path === network && before) return evaluate(target)
    if (scenario === Scenario.Ignore && document && before) return preload(target)
    if (!relinked || path !== page || documents !== 1) return
    return relink(target, scenario === Scenario.Recovered)
  }
  async function serve(request: IncomingMessage, response: ServerResponse) {
    const path = request.url ?? '/'
    const method = request.method
    const document = path.startsWith('/?') || path === '/'
    if (document) documents++
    const hit = live ? /(?:first|second)-live-/.test(path) : targets.includes(path)
    const stale = scenario === Scenario.Stale && documents === 2
    const before = !switched || (stale && !hit)
    const edit = editFor(path, document, before)
    const cut = hit && scenario === Scenario.Interrupted && method !== HEAD
    const emulatorFails = (consoleFirst || slowSession) && path === emulator
    const gateway = (emulatorFails || (hit && refused)) && method !== HEAD
    const corrupt = hit && scenario === Scenario.Corrupt && method !== HEAD
    if (hit && !cut && !switched) await wait()
    if (emulatorFails) await released.promise
    if (hit && (!slowCheck || method === HEAD)) await answered.promise
    // In the isolated cases only the required target expires. Other cold edges still work.
    const isolate = documents === 1 && isolated
    const useOld =
      cut ||
      emulatorFails ||
      !switched ||
      (hit && relinked && method !== HEAD) ||
      (!hit && (stale || isolate || scenario === Scenario.Ignore))
    const source = useOld ? old : destination
    const headers = { ...request.headers, 'accept-encoding': 'identity' }
    const upstream = forward(source + path, { method, headers }, (reply) => {
      const upstreamStatus = corrupt ? STATUS.ok : reply.statusCode
      const status = gateway ? STATUS.gateway : (upstreamStatus ?? STATUS.gateway)
      requests.push({ method, path, status })
      reply.on('error', () => response.destroy())
      if (gateway) {
        reply.resume()
        response.writeHead(status).end()
        return
      }
      if (corrupt) {
        reply.resume()
        response.writeHead(status, { 'content-type': 'application/wasm' }).end('Not Wasm')
        return
      }
      if (cut) return void interrupt(response, reply, wait).catch(() => response.destroy())
      if (edit) return intercept(reply, response, edit)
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
  const { origin, close } = await listen(server)
  const unregister = registerSingleRequestOrigin(origin)
  const required = requiredAssets(dist, SystemLoad.Network)
  return {
    origin,
    target,
    targets,
    loader: loaderAssets(dist, target),
    // A speculative download can reach us before the page has even selected its target.
    expireAfterMount:
      (scenario === Scenario.Expire || scenario === Scenario.Stale) &&
      (name === PageLoad.Session || name === Target.Emulator),
    terminal,
    requests,
    required,
    network,
    emulator,
    /** Answer the requests for the target that the console-first and slow-check cases hold. */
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
      unregister()
      released.resolve()
      answered.resolve()
      await close()
    },
  }
}
