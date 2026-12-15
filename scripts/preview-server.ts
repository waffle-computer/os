import { realpath, stat } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { extname, join, sep } from 'node:path'

const isolation = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
}
const Status = { Ok: 200, NotModified: 304, Missing: 404, Unsupported: 405, Error: 500 } as const
const HttpMethod = { Get: 'GET', Head: 'HEAD' } as const
const Header = {
  AcceptEncoding: 'Accept-Encoding',
  CacheControl: 'Cache-Control',
  ContentEncoding: 'Content-Encoding',
  ContentLength: 'Content-Length',
  ContentType: 'Content-Type',
  ETag: 'ETag',
  IfNoneMatch: 'If-None-Match',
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

const missing = () => new Response(null, { status: Status.Missing, headers: isolation })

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

export function negotiateEncodings(header: string | null): CompressedEncoding[] {
  if (!header) return []
  let brQ: number | undefined
  let gzipQ: number | undefined
  let wildcardQ: number | undefined
  for (const part of header.split(',')) {
    const parsed = parseEncodingItem(part)
    if (!parsed) continue
    if (parsed.token === Encoding.Br) {
      brQ = parsed.q
    } else if (parsed.token === Encoding.Gzip || parsed.token === Encoding.XGzip) {
      gzipQ = parsed.q
    } else if (parsed.token === Encoding.Wildcard) {
      wildcardQ = parsed.q
    }
  }
  const effectiveBr = brQ ?? wildcardQ ?? 0
  const effectiveGzip = gzipQ ?? wildcardQ ?? 0
  const candidates: { readonly encoding: CompressedEncoding; readonly q: number }[] = []
  if (effectiveBr > 0) candidates.push({ encoding: Encoding.Br, q: effectiveBr })
  if (effectiveGzip > 0) candidates.push({ encoding: Encoding.Gzip, q: effectiveGzip })
  candidates.sort((left, right) => right.q - left.q)
  return candidates.map((entry) => entry.encoding)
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
  } catch {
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

async function selectRepresentation(
  root: string,
  file: string,
  info: { readonly size: number; readonly mtimeMs: number },
  compressible: boolean,
  acceptEncoding: string | null,
): Promise<Representation> {
  const identity: Representation = {
    kind: 'ok',
    path: file,
    size: info.size,
    mtimeMs: info.mtimeMs,
    encoding: Encoding.Identity,
  }
  if (!compressible) return identity
  for (const encoding of negotiateEncodings(acceptEncoding)) {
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
  return identity
}

function matchesIfNoneMatch(header: string | null, etag: string): boolean {
  if (!header) return false
  if (header.trim() === Encoding.Wildcard) return true
  for (const candidate of header.split(',')) {
    if (candidate.trim() === etag) return true
  }
  return false
}

async function serveFile(root: string, request: Request): Promise<Response> {
  if (request.method !== HttpMethod.Get && request.method !== HttpMethod.Head) {
    return new Response(null, { status: Status.Unsupported, headers: isolation })
  }
  try {
    const path = decodeURIComponent(new URL(request.url).pathname)
    if (path.includes('\\') || path.split('/').includes('..')) return missing()
    const file = await realpath(join(root, path === '/' ? 'index.html' : path))
    if (!file.startsWith(root + sep)) return missing()
    const info = await stat(file)
    if (!info.isFile()) return missing()

    const compressible = COMPRESSIBLE_EXTENSIONS.has(extname(file).toLowerCase())
    const rep = await selectRepresentation(
      root,
      file,
      info,
      compressible,
      request.headers.get(Header.AcceptEncoding),
    )
    if (rep.kind === 'escape') return missing()

    const etag = `W/"${rep.size}-${rep.mtimeMs}${ETAG_SUFFIX[rep.encoding]}"`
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
  } catch {
    return missing()
  }
}

export function preview(directory: string, port = Number(process.env.PORT ?? DEFAULT_PORT)) {
  const root = realpathSync(directory)
  return Bun.serve({
    hostname: process.env.HOST ?? '127.0.0.1',
    port,
    idleTimeout: PREVIEW_IDLE_TIMEOUT_SECONDS,
    fetch: (request) => serveFile(root, request),
    error: () => new Response(null, { status: Status.Error, headers: isolation }),
  })
}

if (import.meta.main) preview(join(import.meta.dir, 'dist'))
