import { realpath, stat } from 'node:fs/promises'
import { lstatSync, realpathSync } from 'node:fs'
import { extname, join, sep } from 'node:path'
import {
  CLEAR_SITE_DATA_HEADER,
  CLEAR_SITE_DATA_METHOD,
  CLEAR_SITE_DATA_PATH,
  CLEAR_STORAGE,
} from '../src/session/site-data-contract.ts'
import { buildId, INDEX, isAsset, readMetadata } from './preview-build.ts'
import { BUILD_HEADER } from './preview-contract.ts'

const isolation = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
}
const Status = {
  Ok: 200,
  NotModified: 304,
  Forbidden: 403,
  Missing: 404,
  Unsupported: 405,
  NotAcceptable: 406,
  Error: 500,
} as const
const HttpMethod = { Get: 'GET', Head: 'HEAD' } as const
const Header = {
  AcceptEncoding: 'Accept-Encoding',
  Allow: 'Allow',
  CacheControl: 'Cache-Control',
  ContentEncoding: 'Content-Encoding',
  ContentLength: 'Content-Length',
  ContentType: 'Content-Type',
  ETag: 'ETag',
  IfNoneMatch: 'If-None-Match',
  SecFetchSite: 'Sec-Fetch-Site',
  Vary: 'Vary',
} as const
const Encoding = {
  Br: 'br',
  Gzip: 'gzip',
  XGzip: 'x-gzip',
  Wildcard: '*',
  Identity: 'identity',
} as const
type CompressedEncoding = typeof Encoding.Br | typeof Encoding.Gzip
type ServedEncoding = CompressedEncoding | typeof Encoding.Identity

const SIDECAR_EXTENSION: Record<CompressedEncoding, string> = {
  [Encoding.Br]: '.br',
  [Encoding.Gzip]: '.gz',
}
const ETAG_SUFFIX: Record<ServedEncoding, string> = {
  [Encoding.Br]: '-br',
  [Encoding.Gzip]: '-gz',
  [Encoding.Identity]: '',
}
const COMPRESSIBLE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.wasm',
  '.js',
  '.mjs',
  '.css',
  '.json',
  '.html',
  '.svg',
  '.txt',
  '.xml',
  '.map',
])
const DEFAULT_PORT = 4173
export const PREVIEW_IDLE_TIMEOUT_SECONDS = 120
const QUALITY_MAX = 1
const QUALITY_PATTERN = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/

/** What `Sec-Fetch-Site` says of a request that one of the site's own pages made. */
const OWN_PAGE = 'same-origin'
const ABSENT = 'ENOENT'

const missing = () => new Response(null, { status: Status.Missing, headers: isolation })

export function isCompressiblePath(filePath: string): boolean {
  return COMPRESSIBLE_EXTENSIONS.has(extname(filePath).toLowerCase())
}

export function cacheControl(path: string): string {
  return path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache'
}

function parseEncodingItem(rawItem: string): { readonly token: string; readonly q: number } | null {
  const parts = rawItem.split(';')
  const token = parts[0]?.trim().toLowerCase() ?? ''
  if (!token) return null
  let q = QUALITY_MAX
  for (let i = 1; i < parts.length; i++) {
    const param = parts[i]!.trim()
    const eq = param.indexOf('=')
    if (eq < 0) continue
    const key = param.slice(0, eq).trim().toLowerCase()
    if (key !== 'q') continue
    const rawValue = param.slice(eq + 1).trim()
    if (!QUALITY_PATTERN.test(rawValue)) return null
    q = Number(rawValue)
    break
  }
  return { token, q }
}

export interface EncodingNegotiation {
  readonly compressed: readonly CompressedEncoding[]
  readonly identityAllowed: boolean
}

export function negotiateEncodings(header: string | null): CompressedEncoding[] {
  return evaluateAcceptEncoding(header).compressed.slice()
}

export function evaluateAcceptEncoding(header: string | null): EncodingNegotiation {
  if (!header) return { compressed: [], identityAllowed: true }
  let brQ: number | undefined
  let gzipQ: number | undefined
  let identityQ: number | undefined
  let wildcardQ: number | undefined
  for (const part of header.split(',')) {
    const parsed = parseEncodingItem(part)
    if (!parsed) continue
    if (parsed.token === Encoding.Br) {
      brQ = parsed.q
    } else if (parsed.token === Encoding.Gzip || parsed.token === Encoding.XGzip) {
      gzipQ = parsed.q
    } else if (parsed.token === Encoding.Identity) {
      identityQ = parsed.q
    } else if (parsed.token === Encoding.Wildcard) {
      wildcardQ = parsed.q
    }
  }
  const effectiveBr = brQ ?? wildcardQ ?? 0
  const effectiveGzip = gzipQ ?? wildcardQ ?? 0
  const effectiveIdentity = identityQ ?? (wildcardQ === 0 ? 0 : QUALITY_MAX)
  const candidates: { readonly encoding: CompressedEncoding; readonly q: number }[] = []
  if (effectiveBr > 0) candidates.push({ encoding: Encoding.Br, q: effectiveBr })
  if (effectiveGzip > 0) candidates.push({ encoding: Encoding.Gzip, q: effectiveGzip })
  candidates.sort((left, right) => right.q - left.q)
  return {
    compressed: candidates.map((entry) => entry.encoding),
    identityAllowed: effectiveIdentity > 0,
  }
}

type SidecarResult =
  | { readonly kind: 'ok'; readonly path: string; readonly size: number; readonly mtimeMs: number }
  | { readonly kind: 'missing' }
  | { readonly kind: 'escape' }

async function resolveSidecar(
  root: string,
  file: string,
  encoding: CompressedEncoding,
): Promise<SidecarResult> {
  const candidate = file + SIDECAR_EXTENSION[encoding]
  let resolved: string
  try {
    resolved = await realpath(candidate)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== ABSENT) throw error
    return { kind: 'missing' }
  }
  if (!resolved.startsWith(root + sep)) return { kind: 'escape' }
  const info = await stat(resolved)
  if (!info.isFile()) return { kind: 'missing' }
  return { kind: 'ok', path: resolved, size: info.size, mtimeMs: info.mtimeMs }
}

type Representation =
  | {
      readonly kind: 'ok'
      readonly path: string
      readonly size: number
      readonly mtimeMs: number
      readonly encoding: ServedEncoding
    }
  | { readonly kind: 'escape' }
  | { readonly kind: 'not-acceptable' }

async function selectRepresentation(
  root: string,
  file: string,
  info: { readonly size: number; readonly mtimeMs: number },
  compressible: boolean,
  acceptEncoding: string | null,
): Promise<Representation> {
  const negotiation = evaluateAcceptEncoding(acceptEncoding)
  const identity: Representation = {
    kind: 'ok',
    path: file,
    size: info.size,
    mtimeMs: info.mtimeMs,
    encoding: Encoding.Identity,
  }
  if (!compressible) {
    return negotiation.identityAllowed ? identity : { kind: 'not-acceptable' }
  }
  for (const encoding of negotiation.compressed) {
    const sidecar = await resolveSidecar(root, file, encoding)
    if (sidecar.kind === 'escape') return { kind: 'escape' }
    if (sidecar.kind !== 'ok') continue
    return {
      kind: 'ok',
      path: sidecar.path,
      size: sidecar.size,
      mtimeMs: sidecar.mtimeMs,
      encoding,
    }
  }
  return negotiation.identityAllowed ? identity : { kind: 'not-acceptable' }
}

function matchesIfNoneMatch(header: string | null, etag: string): boolean {
  if (!header) return false
  if (header.trim() === Encoding.Wildcard) return true
  for (const candidate of header.split(',')) {
    if (candidate.trim() === etag) return true
  }
  return false
}

/**
 * The answer to a request for `CLEAR_SITE_DATA_PATH`, or undefined for any other `path`. It has the
 * browser delete everything the site stored, so only the site's own page may ask: the browser sets
 * `Sec-Fetch-Site` itself and no page can, and a request without it is refused. `Origin` would not
 * do, because behind an HTTPS proxy this server does not know its own.
 */
export function clearSiteData(
  path: string,
  method: string | undefined,
  fetchSite: string | null | undefined,
): Response | undefined {
  if (path !== CLEAR_SITE_DATA_PATH) return undefined
  const headers = { ...isolation, [Header.CacheControl]: 'no-store' }
  if (method !== CLEAR_SITE_DATA_METHOD) {
    return new Response(null, {
      status: Status.Unsupported,
      headers: { ...headers, [Header.Allow]: CLEAR_SITE_DATA_METHOD },
    })
  }
  if (fetchSite !== OWN_PAGE) return new Response(null, { status: Status.Forbidden, headers })
  return new Response(null, {
    status: Status.Ok,
    headers: { ...headers, [CLEAR_SITE_DATA_HEADER]: CLEAR_STORAGE },
  })
}

function respond(site: Site, request: Request): Response | Promise<Response> {
  const { pathname } = new URL(request.url)
  const fetchSite = request.headers.get(Header.SecFetchSite)
  return clearSiteData(pathname, request.method, fetchSite) ?? serveFile(site, request)
}

interface Site {
  readonly root: string
  readonly id?: string
}

// realpath also reports ENOENT for dangling links. Confirm a missing component
// beneath a real assets directory before announcing that a build lacks a file.
function absentAsset({ root, id }: Site, url: URL): Response {
  const path = url.pathname.slice(1)
  if (!id || url.href !== url.origin + url.pathname || !isAsset(path)) return missing()
  let parent = root
  for (const name of path.split('/')) {
    const child = join(parent, name)
    const info = lstatSync(child, { throwIfNoEntry: false })
    if (!info && parent !== root) {
      return new Response(null, {
        status: Status.Missing,
        headers: { ...isolation, [Header.CacheControl]: 'no-store', [BUILD_HEADER]: id },
      })
    }
    if (!info?.isDirectory()) return missing()
    parent = child
  }
  return missing()
}

async function serveFile(site: Site, request: Request): Promise<Response> {
  if (request.method !== HttpMethod.Get && request.method !== HttpMethod.Head) {
    return new Response(null, { status: Status.Unsupported, headers: isolation })
  }
  const { root, id } = site
  const url = new URL(request.url)
  let path: string
  try {
    path = decodeURIComponent(url.pathname)
  } catch {
    return missing()
  }
  if (path.includes('\\') || path.includes('\0') || path.split('/').includes('..')) return missing()
  const index = join(root, INDEX)
  let file: string
  try {
    file = await realpath(path === '/' ? index : join(root, path))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === ABSENT) return absentAsset(site, url)
    throw error
  }
  if (!file.startsWith(root + sep)) return missing()
  const info = await stat(file)
  if (!info.isFile()) return missing()

  const compressible = isCompressiblePath(file)
  const rep = await selectRepresentation(
    root,
    file,
    info,
    compressible,
    request.headers.get(Header.AcceptEncoding),
  )
  if (rep.kind === 'escape') return missing()
  if (rep.kind === 'not-acceptable') {
    return new Response(null, {
      status: Status.NotAcceptable,
      headers: { ...isolation, [Header.Vary]: Header.AcceptEncoding },
    })
  }

  const validator = id && file === index ? id : `${rep.size}-${rep.mtimeMs}`
  const etag = `W/"${validator}${ETAG_SUFFIX[rep.encoding]}"`
  const headers: Record<string, string> = {
    ...isolation,
    [Header.ETag]: etag,
    [Header.CacheControl]: cacheControl(path),
  }
  if (compressible) headers[Header.Vary] = Header.AcceptEncoding
  if (matchesIfNoneMatch(request.headers.get(Header.IfNoneMatch), etag)) {
    return new Response(null, { status: Status.NotModified, headers })
  }

  headers[Header.ContentType] = Bun.file(file).type
  headers[Header.ContentLength] = String(rep.size)
  if (rep.encoding !== Encoding.Identity) {
    headers[Header.ContentEncoding] = rep.encoding
  }
  if (request.method === HttpMethod.Head) {
    return new Response(null, { status: Status.Ok, headers })
  }
  return new Response(Bun.file(rep.path), { status: Status.Ok, headers })
}

export function preview(directory: string, port = Number(process.env.PORT ?? DEFAULT_PORT)) {
  const root = realpathSync(directory)
  const index = join(root, INDEX)
  const id = lstatSync(index, { throwIfNoEntry: false }) && buildId(readMetadata(index))
  const site = { root, id }
  return Bun.serve({
    hostname: process.env.HOST ?? '127.0.0.1',
    port,
    idleTimeout: PREVIEW_IDLE_TIMEOUT_SECONDS,
    fetch: (request) => respond(site, request),
    error: () => new Response(null, { status: Status.Error, headers: isolation }),
  })
}

if (import.meta.main) preview(join(import.meta.dir, 'dist'))
