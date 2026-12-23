import { BUILD_HEADER, BUILD_ID_PATTERN, BUILD_META } from '../../scripts/preview-contract'
import { META_PREFIX, type BOOT_WORKERS, type Owner } from '../../scripts/update-contract'

/** How long a failure is held back while its file is checked. */
export const DEADLINE_MS = 3_000
/** How long the check itself may take. Its answer can still replace a failure on the screen. */
export const CHECK_LIMIT_MS = 30_000
const MISSING = 404
const HASHED_ASSET = /^\/assets\/[\w.-]+-[\w-]{8}\.(?:js|css|wasm)$/

/** `answer`, or false when it takes longer than `ms`. */
export function within(answer: Promise<boolean>, ms: number): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>()
  const timer = setTimeout(() => resolve(false), ms)
  void answer.then(resolve)
  return promise.finally(() => clearTimeout(timer))
}

export function documentId(): string | undefined {
  const markers = document.querySelectorAll<HTMLMetaElement>(`meta[name="${BUILD_META}"]`)
  const id = markers[0]?.content
  if (markers.length === 1 && id && BUILD_ID_PATTERN.test(id)) return id
}

/** The files that the build lists for one load, or for the Workers of a boot. */
export function requiredFiles(owner: Owner | typeof BOOT_WORKERS): readonly string[] {
  const meta = document.querySelector<HTMLMetaElement>(`meta[name="${META_PREFIX}${owner}"]`)
  return meta?.content ? meta.content.split(' ') : []
}

/** Accept only the literal same-origin URLs emitted for this build. */
export function assetPath(url: string, origin: string): string | undefined {
  if (!url.startsWith(origin)) return
  const path = url.slice(origin.length)
  if (HASHED_ASSET.test(path)) return path
}

export async function changed(
  url: string,
  id: string,
  signal: AbortSignal,
  request: (
    url: string,
    init: RequestInit,
  ) => Promise<Pick<Response, 'headers' | 'url' | 'redirected' | 'status'>> = fetch,
  origin = location.origin,
): Promise<boolean> {
  if (signal.aborted || !BUILD_ID_PATTERN.test(id) || !assetPath(url, origin)) return false
  try {
    const response = await request(url, {
      method: 'HEAD',
      mode: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      signal,
    })
    const current = response.headers.get(BUILD_HEADER)
    return (
      !signal.aborted &&
      !response.redirected &&
      response.url === url &&
      response.status === MISSING &&
      current !== null &&
      BUILD_ID_PATTERN.test(current) &&
      current !== id
    )
  } catch {
    return false
  }
}
