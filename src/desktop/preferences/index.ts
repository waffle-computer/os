import { LayoutMode, type LayoutModeValue } from '../../wm/contract'
import { themes, type Theme, type Wallpaper } from '../themes'
import { bindAppearance, type ApplyTerminal } from './binding'
import {
  customImage,
  decode,
  localImage,
  imageAttempt,
  ImageTimeout,
  type ImageStore,
  type LoadImage,
} from './images'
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

interface PendingWallpaper {
  readonly wall: Wallpaper
  readonly controller: AbortController
  readonly done: Promise<void>
}

export class Settings {
  readonly #storage?: StoragePort
  readonly #images: ImageStore
  readonly #load?: LoadImage
  readonly #lifetime = new AbortController()
  readonly #listeners = new Set<Listener>()
  readonly #bindings = new Set<ReturnType<typeof bindAppearance>>()
  readonly #startup = new AbortController()
  #displayed?: Wallpaper
  #restoring?: PendingWallpaper
  #choice?: PendingWallpaper
  #current: Preferences
  #restoreSelected: boolean
  #pendingCustom?: Wallpaper
  #writing = Promise.resolve()
  readonly #release = Promise.withResolvers<void>()
  /** The initial background is applied, all usable images failed, or this attachment ended. */
  readonly ready: Promise<void>

  constructor({ storage, images = localImage, load }: Options = {}) {
    this.#storage = storage
    this.#images = images
    const decoder = load ?? (typeof Image === 'undefined' ? undefined : decode)
    if (decoder)
      this.#load = (url, signal) => imageAttempt(signal, (active) => decoder(url, active))
    const { current, selectedCustom } = restore(storage)
    this.#current = current
    this.#restoreSelected = selectedCustom
    this.ready = Promise.race([this.#start(), this.#release.promise])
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
    this.#lifetime.signal.throwIfAborted()
    const binding = bindAppearance(root, terminal)
    this.#bindings.add(binding)
    binding.apply(this.#current, this.#displayed)
    return () => {
      if (this.#bindings.delete(binding)) binding.dispose()
    }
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
    this.#release.resolve()
    this.#choice?.controller.abort()
    this.#startup.abort()
    for (const binding of this.#bindings) binding.dispose()
    this.#bindings.clear()
    this.#listeners.clear()
    const custom = this.#current.custom ?? this.#pendingCustom
    this.#pendingCustom = undefined
    if (custom) URL.revokeObjectURL(custom.url)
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
    if (wall === this.#choice?.wall) return this.#choice.done
    this.#choice?.controller.abort()
    this.#choice = undefined
    if (wall === this.#displayed) return this.#show(wall)
    const choice = this.#request(theme, wall, file)
    this.#choice = choice
    try {
      await choice.done
    } finally {
      if (choice === this.#choice) this.#choice = undefined
    }
  }

  #request(theme: Theme, wall: Wallpaper, file?: File): PendingWallpaper {
    if (wall === this.#restoring?.wall && !this.#startup.signal.aborted) {
      const request = this.#restoring
      this.#restoring = undefined
      return request
    }
    const controller = new AbortController()
    const done = this.#choose(controller.signal, theme, wall, file)
    return { controller, wall, done }
  }

  async #choose(signal: AbortSignal, theme: Theme, wall: Wallpaper, file?: File) {
    try {
      if (file && !this.#load) throw new Error('An image decoder is required')
      await this.#load?.(wall.url, signal)
      if (file && !signal.aborted) await this.#saveImage(file, signal)
    } catch (error) {
      if (!signal.aborted) throw error
    }
    if (signal.aborted) return
    this.#startup.abort()
    this.#restoreSelected = false
    const previous = this.#current.custom ?? this.#pendingCustom
    this.#pendingCustom = undefined
    this.#commit({ theme, wall, custom: file ? wall : previous })
    this.#release.resolve()
    if (file && previous) URL.revokeObjectURL(previous.url)
  }

  async #start() {
    const { theme, wall } = this.#current
    const [fallback] = theme.wallpapers
    const custom = this.#restoreImage()
    const failure = this.#restoreSelected ? await custom : await this.#restoreWall(wall)
    if (!this.#displayed && (this.#restoreSelected || wall !== fallback))
      await this.#restoreWall(fallback, failure instanceof ImageTimeout)
    // A picker selection may have superseded the last automatic attempt.
    while (!this.#displayed && this.#choice) await this.#choice.done.catch(() => {})
  }

  async #restoreImage() {
    let wall: Wallpaper
    try {
      const blob = this.#restoreSelected
        ? await imageAttempt(this.#lifetime.signal, () => this.#images.read())
        : await this.#images.read()
      if (!blob || !this.#load || this.#lifetime.signal.aborted || this.#current.custom) return
      wall = customImage(blob)
      if (this.#restoreSelected) {
        this.#pendingCustom = wall
        await this.#load(wall.url, this.#startup.signal)
        if (!this.#pendingCustom) return
      }
    } catch (error) {
      if (this.#pendingCustom) URL.revokeObjectURL(this.#pendingCustom.url)
      this.#pendingCustom = undefined
      return error
    }
    this.#pendingCustom = undefined
    if (!this.#restoreSelected) return this.#commit({ custom: wall })
    this.#restoreSelected = false
    this.#commit({ wall, custom: wall })
  }

  async #restoreWall(wall: Wallpaper, temporary = false) {
    const { signal } = this.#startup
    // A picker choice can still fail. Only fetch a fallback if it did not replace startup.
    while (this.#choice && !signal.aborted) await this.#choice.done.catch(() => {})
    if (signal.aborted) return
    const done = this.#restoreStill(wall, signal, temporary)
    this.#restoring = { controller: this.#startup, wall, done }
    try {
      await done
    } catch (error) {
      // The picker sees the decode error. Automatic restoration can still fall back.
      return error
    } finally {
      this.#restoring = undefined
    }
  }

  async #restoreStill(wall: Wallpaper, signal: AbortSignal, temporary: boolean) {
    try {
      await this.#load?.(wall.url, signal)
    } catch (error) {
      if (!signal.aborted) throw error
    }
    if (signal.aborted) return
    // A timeout leaves the preference intact unless the picker explicitly chose the fallback.
    this.#show(wall, temporary && this.#choice?.wall !== wall)
  }

  #show(wall: Wallpaper, temporary = false) {
    if (!temporary && (this.#restoreSelected || wall !== this.#current.wall)) {
      this.#restoreSelected = false
      return this.#commit({ wall })
    }
    if (wall === this.#displayed) return
    this.#displayed = wall
    this.#apply()
  }

  #apply() {
    for (const binding of this.#bindings) binding.apply(this.#current, this.#displayed)
  }

  #commit(changes: Partial<Preferences>) {
    if (this.#lifetime.signal.aborted) return
    this.#current = Object.freeze({ ...this.#current, ...changes })
    if (changes.wall) this.#displayed = changes.wall
    remember(this.#storage, this.#current, this.#restoreSelected)
    this.#apply()
    for (const listener of this.#listeners) listener(this.#current)
  }
}
