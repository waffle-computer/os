import { LayoutMode, type LayoutModeValue } from '../../wm/contract'
import { themes, type Theme, type Wallpaper } from '../themes'
import { bindAppearance, type ApplyTerminal } from './binding'
import { customImage, decode, localImage, preload, type ImageStore, type LoadImage } from './images'
import {
  controls,
  remember,
  restore,
  type Controls,
  type Preferences,
  type StoragePort,
} from './state'

export { themes, type Theme, type Wallpaper } from '../themes'
export { ranges, type Preferences } from './state'

interface Options {
  readonly storage?: StoragePort
  readonly images?: ImageStore
  readonly load?: LoadImage
}

type Listener = (prefs: Preferences) => void

export class Settings {
  readonly #storage?: StoragePort
  readonly #images: ImageStore
  readonly #load?: LoadImage
  readonly #lifetime = new AbortController()
  readonly #listeners = new Set<Listener>()
  readonly #bindings = new Set<() => void>()
  #choice = new AbortController()
  #current: Preferences
  #restoreSelected: boolean
  #writing = Promise.resolve()
  readonly ready: Promise<void>

  constructor({ storage, images = localImage, load }: Options = {}) {
    this.#storage = storage
    this.#images = images
    this.#load = load ?? (typeof Image === 'undefined' ? undefined : decode)
    const { current, selectedCustom } = restore(storage)
    this.#current = current
    this.#restoreSelected = selectedCustom
    this.ready = this.#restoreImage()
    if (this.#load && typeof Image !== 'undefined') void this.#start(current, this.#load)
  }

  snapshot(): Preferences {
    return this.#current
  }

  follow(listener: Listener): () => void {
    this.#lifetime.signal.throwIfAborted()
    this.#listeners.add(listener)
    listener(this.#current)
    return () => this.#listeners.delete(listener)
  }

  bind(root: HTMLElement, terminal?: ApplyTerminal): () => void {
    const binding = bindAppearance(root, terminal)
    const stop = this.follow(binding.apply)
    const detach = () => {
      if (!this.#bindings.delete(detach)) return
      stop()
      binding.dispose()
    }
    this.#bindings.add(detach)
    return detach
  }

  update(values: Partial<Controls>): void {
    this.#commit(controls(values, this.#current))
  }

  /** Only a published WM frame confirms a new layout, including keyboard changes. */
  observeLayout(layout: LayoutModeValue): void {
    if (layout !== this.#current.layout && Object.values(LayoutMode).includes(layout))
      this.#commit({ layout })
  }

  async chooseTheme(theme: Theme): Promise<void> {
    if (!themes.includes(theme)) throw new TypeError('Unknown theme')
    await this.#select(theme, theme.wallpapers[0])
  }

  async chooseWallpaper(wall: Wallpaper): Promise<void> {
    const { theme, custom } = this.#current
    if (!theme.wallpapers.includes(wall) && (!custom || custom !== wall))
      throw new TypeError('Unknown wallpaper')
    await this.#select(theme, wall)
  }

  async addWallpaper(file: File): Promise<void> {
    const wall = customImage(file)
    try {
      await this.#select(this.#current.theme, wall, file)
    } finally {
      if (wall !== this.#current.custom) URL.revokeObjectURL(wall.url)
    }
  }

  dispose(): void {
    if (this.#lifetime.signal.aborted) return
    this.#lifetime.abort()
    this.#choice.abort()
    for (const detach of this.#bindings) detach()
    this.#listeners.clear()
    if (this.#current.custom) URL.revokeObjectURL(this.#current.custom.url)
  }

  #saveImage(file: File, signal: AbortSignal) {
    // A slow write must finish before a newer image can replace it.
    const write = this.#writing.then(() => {
      signal.throwIfAborted()
      return this.#images.write(file)
    })
    this.#writing = write.catch(() => {})
    return write
  }

  async #select(theme: Theme, wall: Wallpaper, file?: File) {
    this.#lifetime.signal.throwIfAborted()
    this.#choice.abort()
    this.#choice = new AbortController()
    const { signal } = this.#choice
    try {
      if (file && !this.#load) throw new Error('An image decoder is required')
      if (wall !== this.#current.wall) await this.#load?.(wall.url, signal)
      if (file && !signal.aborted) await this.#saveImage(file, signal)
    } catch (error) {
      if (!signal.aborted) throw error
    }
    if (signal.aborted) return
    this.#restoreSelected = false
    const previous = this.#current.custom
    this.#commit({ theme, wall, custom: file ? wall : previous })
    if (file && previous) URL.revokeObjectURL(previous.url)
  }

  async #restoreImage() {
    const { signal } = this.#lifetime
    let wall: Wallpaper | undefined
    try {
      const blob = await this.#images.read()
      if (!blob || !this.#load || signal.aborted || this.#current.custom) {
        this.#restoreSelected = false
        return
      }
      wall = customImage(blob)
      await this.#load(wall.url, signal)
    } catch {
      this.#restoreSelected = false
      if (wall) URL.revokeObjectURL(wall.url)
      return
    }
    if (signal.aborted || this.#current.custom) return URL.revokeObjectURL(wall.url)
    const active = this.#restoreSelected ? wall : this.#current.wall
    this.#restoreSelected = false
    this.#commit({ wall: active, custom: wall })
  }

  async #start({ theme, wall }: Preferences, load: LoadImage) {
    const { signal } = this.#lifetime
    try {
      await load(wall.url, signal)
    } catch {
      if (wall === this.#current.wall) this.#commit({ wall: theme.wallpapers[0] })
    }
    await preload(wall, signal)
  }

  #commit(changes: Partial<Preferences>) {
    if (this.#lifetime.signal.aborted) return
    this.#current = Object.freeze({ ...this.#current, ...changes })
    remember(this.#storage, this.#current, this.#restoreSelected)
    for (const listener of this.#listeners) listener(this.#current)
  }
}
