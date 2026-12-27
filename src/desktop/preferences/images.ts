import { themes, type Wallpaper } from '../themes'
import { CUSTOM } from './state'

export interface ImageStore {
  read(): Promise<Blob | undefined>
  write(image: Blob): Promise<void>
}

// Keep the blob out of synchronous localStorage. Never persist a blob URL.
const CACHE = 'waffle.desktop.wallpaper'
const IMAGE = '/waffle/desktop/wallpaper'

export const localImage: ImageStore = {
  async read() {
    const entry = await caches.match(IMAGE, { cacheName: CACHE })
    return entry?.blob()
  },
  async write(image) {
    const store = await caches.open(CACHE)
    await store.put(IMAGE, new Response(image))
  },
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

// Warm the HTTP cache one still at a time without decoding every theme into memory.
type RequestImage = (url: string, options: RequestInit) => Promise<Response>

export async function preload(
  active: Wallpaper,
  signal: AbortSignal,
  request: RequestImage = fetch,
) {
  for (const {
    wallpapers: [first],
  } of themes) {
    if (signal.aborted) return
    if (first === active) continue
    try {
      const response = await request(first.url, { signal, priority: 'low' })
      await response.blob()
    } catch {
      // A missing image need not prevent other themes loading.
    }
  }
}
