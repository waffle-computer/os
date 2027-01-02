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
  browserStorage,
  controls,
  CUSTOM,
  edit,
  restore,
  sameSelection,
  type Selection,
  type Controls,
  type Preferences,
  type StoragePort,
} from './state'
import { Picker, upload, type PickerState } from './picker'
import { publishChoice, type StoredImage } from './publication'

export { themes, type Theme, type Wallpaper } from '../themes'
export { ranges, type Preferences } from './state'

interface Options {
  readonly storage?: StoragePort | null
  readonly images?: ImageStore
  readonly load?: LoadImage
}

type Listener = (prefs: Preferences) => void

export type { PickerState }

interface PendingWallpaper {
  readonly wall: Wallpaper
  readonly controller: AbortController
  readonly done: Promise<void>
}

export class Settings {
  readonly #storage: StoragePort | null
  readonly #images: ImageStore
  readonly #load?: (wall: Wallpaper, signal: AbortSignal) => Promise<void>
  readonly #picker = new Picker()
  readonly #lifetime = new AbortController()
  readonly #listeners = new Set<Listener>()
  readonly #bindings = new Set<ReturnType<typeof bindAppearance>>()
  readonly #startup = new AbortController()
  #displayed?: Wallpaper
  #restoring?: PendingWallpaper
  #choice?: PendingWallpaper
  #current: Preferences
  #observedLayout: LayoutModeValue
  #restoreSelected: boolean
  #pendingCustom?: Wallpaper
  readonly #initial: Selection
  #source?: StoredImage
  readonly #release = Promise.withResolvers<void>()
  /** The initial background is applied, all usable images failed, or this attachment ended. */
  readonly ready: Promise<void>

  constructor({ storage = browserStorage(), images = localImage, load }: Options = {}) {
    this.#storage = storage
    this.#images = images
    const decoder = load ?? (typeof Image === 'undefined' ? undefined : decode)
    if (decoder) {
      this.#load = async (wall, signal) => {
        await imageAttempt(signal, (active) => decoder(wall.url, active))
        if (signal.aborted) return
        this.#picker.decoded(wall)
      }
    }
    const { current, selection } = restore(storage)
    this.#current = current
    this.#observedLayout = current.layout
    this.#initial = selection
    this.#restoreSelected = selection.wall === CUSTOM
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

  followPicker(listener: (state: PickerState) => void): () => void {
    this.#lifetime.signal.throwIfAborted()
    return this.#picker.follow(listener)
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
    const changes = { ...values }
    void edit(
      this.#storage,
      this.#lifetime.signal,
      (latest) => controls(changes, latest),
      () => this.#commit(controls(changes, this.#current)),
    )
  }

  /** A retained stage owns its layout even if another tab saved a newer preference. */
  attachLayout(layout: LayoutModeValue): void {
    this.#observedLayout = layout
    if (layout !== this.#current.layout) this.#commit({ layout })
  }

  /** Only a published WM frame confirms a new layout, including keyboard changes. */
  observeLayout(layout: LayoutModeValue): void {
    if (layout === this.#observedLayout || !Object.values(LayoutMode).includes(layout)) return
    this.#observedLayout = layout
    void edit(
      this.#storage,
      this.#lifetime.signal,
      () => ({ layout }),
      () => this.#commit({ layout }),
    )
  }

  async chooseTheme(theme: Theme): Promise<void> {
    if (!themes.includes(theme)) throw new TypeError('Unknown theme')
    await this.#select(theme)
  }

  async chooseWallpaper(wall: Wallpaper): Promise<void> {
    const { theme, custom } = this.#current
    if (!theme.wallpapers.includes(wall) && (!custom || custom !== wall))
      throw new TypeError('Unknown wallpaper')
    await this.#select(wall)
  }

  async addWallpaper(file: File): Promise<void> {
    this.#lifetime.signal.throwIfAborted()
    let wall: Wallpaper
    try {
      wall = customImage(file)
    } catch (error) {
      this.#cancelChoice()
      this.#picker.fail(error, upload)
      throw error
    }
    try {
      await this.#select(wall, file)
    } finally {
      if (wall !== this.#current.custom) URL.revokeObjectURL(wall.url)
    }
  }

  dispose(): void {
    if (this.#lifetime.signal.aborted) return
    this.#lifetime.abort()
    this.#release.resolve()
    this.#cancelChoice()
    this.#startup.abort()
    for (const binding of this.#bindings) binding.dispose()
    this.#bindings.clear()
    this.#listeners.clear()
    this.#picker.dispose()
    const custom = this.#current.custom ?? this.#pendingCustom
    this.#pendingCustom = undefined
    this.#source = undefined
    if (custom) URL.revokeObjectURL(custom.url)
  }

  #cancelChoice() {
    this.#choice?.controller.abort()
    this.#choice = undefined
  }

  async #select(target: Theme | Wallpaper, file?: File) {
    this.#lifetime.signal.throwIfAborted()
    const theme = 'wallpapers' in target ? target : this.#current.theme
    const wall = 'wallpapers' in target ? target.wallpapers[0] : target
    if (wall === this.#choice?.wall) {
      const { done } = this.#choice
      this.#picker.start(target)
      return done
    }
    this.#cancelChoice()
    const choice = this.#request(theme, wall, file)
    this.#choice = choice
    this.#picker.start(file ? upload : target)
    try {
      await choice.done
    } catch (error) {
      if (choice === this.#choice) {
        this.#choice = undefined
        this.#picker.fail(error)
      }
      throw error
    }
    if (choice !== this.#choice) return
    this.#choice = undefined
    this.#picker.finish()
  }

  #request(theme: Theme, wall: Wallpaper, file?: File): PendingWallpaper {
    const pending = this.#restoring
    if (pending?.wall === wall && !pending.controller.signal.aborted) {
      this.#restoring = undefined
      // Share the decode, but check the saved choice from the time of this click.
      const { controller } = pending
      const done = this.#choose(controller.signal, theme, wall, file, pending.done)
      return { controller, wall, done }
    }
    const controller = new AbortController()
    const done = this.#choose(controller.signal, theme, wall, file)
    return { controller, wall, done }
  }

  async #choose(
    signal: AbortSignal,
    theme: Theme,
    wall: Wallpaper,
    file?: File,
    restoring?: Promise<void>,
  ) {
    const { selection } = restore(this.#storage)
    try {
      if (file && !this.#load) throw new Error('An image decoder is required')
      if (restoring) await restoring
      else if (wall !== this.#displayed) await this.#load?.(wall, signal)
      if (signal.aborted) return
      // Another tab may have retired this gallery entry. Re-publish its bytes under a fresh ID.
      const stale = wall === this.#current.custom && this.#source?.id !== selection.image
      const blob = file ?? (stale ? this.#source?.blob : undefined)
      const source = await publishChoice(this.#storage, this.#images, signal, selection, {
        theme,
        wall,
        blob,
      })
      if (source && !signal.aborted) this.#source = source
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
    const temporary = this.#restoreSelected ? await custom : await this.#restoreWall(wall)
    if (!this.#displayed && (this.#restoreSelected || wall !== fallback))
      await this.#restoreWall(fallback, temporary)
    // A picker selection may have superseded the last automatic attempt.
    while (!this.#displayed && this.#choice) await this.#choice.done.catch(() => {})
  }

  async #restoreImage() {
    const id = this.#initial.image
    if (!id) return
    let blob: Blob | undefined
    try {
      blob = this.#restoreSelected
        ? await imageAttempt(this.#lifetime.signal, () => this.#images.read(id))
        : await this.#images.read(id)
    } catch {
      // An unavailable cache tells us nothing about the saved image.
      return true
    }
    if (!blob || !this.#load || this.#lifetime.signal.aborted || this.#current.custom) return
    let wall: Wallpaper
    try {
      wall = customImage(blob)
      this.#source = { id, blob }
      if (this.#restoreSelected) {
        this.#pendingCustom = wall
        await this.#load(wall, this.#startup.signal)
        if (!this.#pendingCustom) return
      }
    } catch (error) {
      if (this.#pendingCustom) {
        URL.revokeObjectURL(this.#pendingCustom.url)
        this.#source = undefined
        this.#pendingCustom = undefined
      }
      return error instanceof ImageTimeout
    }
    this.#pendingCustom = undefined
    if (!this.#restoreSelected) {
      this.#commit({ custom: wall })
      return
    }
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
    } catch {
      // The picker sees the error. Automatic restoration can still fall back. Theme wallpapers
      // are fixed files, so a failed load is temporary and the saved choice stays.
      return true
    } finally {
      this.#restoring = undefined
    }
  }

  async #restoreStill(wall: Wallpaper, signal: AbortSignal, temporary: boolean) {
    try {
      await this.#load?.(wall, signal)
    } catch (error) {
      if (!signal.aborted) throw error
    }
    if (signal.aborted) return
    // Only a missing or corrupt selection needs automatic repair. Picker actions publish separately.
    if (!this.#choice && !temporary && (this.#restoreSelected || wall !== this.#current.wall)) {
      const theme = this.#current.theme.key
      await edit(this.#storage, signal, (latest) => {
        if (this.#choice || !sameSelection(latest, this.#initial)) return
        return { theme, wall: wall.key }
      })
      if (signal.aborted) return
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
    this.#apply()
    for (const listener of this.#listeners) listener(this.#current)
  }
}
