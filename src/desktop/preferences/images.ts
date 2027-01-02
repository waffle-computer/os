import type { Wallpaper } from '../themes'
import { CUSTOM } from './state'

export interface ImageStore {
  read(id: string): Promise<Blob | undefined>
  write(image: Blob, id: string): Promise<void>
  remove(id: string): Promise<void>
}

// Keep the blob out of synchronous localStorage. Never persist a blob URL.
const CACHE = 'waffle.desktop.wallpaper'
const IMAGE = '/waffle/desktop/wallpaper/'

export const localImage: ImageStore = {
  async read(id) {
    const entry = await caches.match(IMAGE + id, { cacheName: CACHE })
    return entry?.blob()
  },
  async write(image, id) {
    const store = await caches.open(CACHE)
    await store.put(IMAGE + id, new Response(image))
  },
  async remove(id) {
    const store = await caches.open(CACHE)
    await store.delete(IMAGE + id)
  },
}

// Each real attempt gets its own deadline. Cache Storage ignores cancellation, so also
// retire the wait itself. The browser decoder drops its src when the signal aborts.
export const IMAGE_TIMEOUT_MS = 30_000

export class ImageTimeout extends Error {}

export async function imageAttempt<T>(
  owner: AbortSignal,
  start: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  owner.throwIfAborted()
  const timeout = new AbortController()
  const signal = AbortSignal.any([owner, timeout.signal])
  const { promise, reject } = Promise.withResolvers<never>()
  const timer = setTimeout(
    () => timeout.abort(new ImageTimeout('Wallpaper loading timed out')),
    IMAGE_TIMEOUT_MS,
  )
  const cancel = () => {
    clearTimeout(timer)
    reject(signal.reason)
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    return await Promise.race([start(signal), promise])
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
  }
}

const formats = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/avif'])

export function customImage(blob: Blob): Wallpaper {
  if (!formats.has(blob.type)) throw new TypeError('Choose a PNG, JPEG, WebP or AVIF image')
  const url = URL.createObjectURL(blob)
  return Object.freeze({ key: CUSTOM, name: 'My image', url, thumbnail: url })
}

export type LoadImage = (url: string, signal: AbortSignal) => Promise<void>

export const decode: LoadImage = async (url, signal) => {
  signal.throwIfAborted()
  const image = new Image()
  const cancel = () => image.removeAttribute('src')
  signal.addEventListener('abort', cancel, { once: true })
  try {
    image.src = url
    await image.decode()
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}
