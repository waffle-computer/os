import {
  type DesktopFiles,
  type FileEntry,
  fileError,
  HOME_PATH,
  Kind,
  MANUAL_REFRESH,
} from '../../session/home/files'
import { homeTree, Sort, View, visible } from './list'

interface Preview {
  readonly entry: FileEntry
  readonly text: string
}

export interface FilesState {
  readonly path: string
  readonly entries: readonly FileEntry[]
  readonly places: readonly string[]
  readonly preview?: Preview
  readonly filter: string
  readonly sort: Sort
  readonly view: View
  readonly canBack: boolean
  readonly canForward: boolean
  readonly saving: boolean
  readonly watchWarning?: string
  readonly error?: string
}

type Listener = (state: FilesState) => void
const Direction = { Back: 'back', Forward: 'forward' } as const
type Direction = (typeof Direction)[keyof typeof Direction]

export class FilesModel {
  private readonly listeners = new Set<Listener>()
  private readonly searches = new Set<() => void>()
  private readonly previous: string[] = []
  private readonly next: string[] = []
  private watching?: Promise<void>
  private all: readonly FileEntry[] = []
  private index?: Promise<readonly FileEntry[]>
  private scan?: AbortController
  private request = 0
  private loading = false
  private dirty = false
  private disposed = false
  private current: FilesState = {
    path: HOME_PATH,
    entries: [],
    places: [HOME_PATH],
    filter: '',
    sort: Sort.Name,
    view: View.Grid,
    canBack: false,
    canForward: false,
    saving: false,
  }

  private constructor(
    private readonly port: DesktopFiles,
    private readonly start: string,
  ) {
    const watch = port.watch?.bind(port)
    if (!watch) {
      this.update({ watchWarning: MANUAL_REFRESH })
      return
    }
    // The session resolves a revoked watch and rejects an unexpected stop.
    this.watching = Promise.try(watch, () => this.changed()).then(
      () => this.watchEnded(),
      () => this.watchEnded(MANUAL_REFRESH),
    )
  }

  static async create(port: DesktopFiles, start: string = HOME_PATH) {
    const model = new FilesModel(port, start)
    await model.open(start)
    return model
  }

  get state() {
    return this.current
  }

  subscribe(listener: Listener) {
    this.listeners.add(listener)
    listener(this.current)
    return () => {
      this.listeners.delete(listener)
    }
  }

  search(): Promise<readonly FileEntry[]> {
    if (this.index) return this.index
    const scan = new AbortController()
    this.scan = scan
    // Register the read before entering the port. A burst can supersede it before any I/O.
    const index = Promise.resolve().then(() => homeTree(this.port, scan.signal))
    this.index = index
    const finish = (cache: boolean) => {
      if (this.index !== index) return
      this.scan = undefined
      if (!this.watching || !cache) this.index = undefined
    }
    void index.then(
      () => finish(true),
      () => finish(false),
    )
    return index
  }

  /** Follow Home itself. A folder reload may still be waiting when a newer change arrives. */
  followSearch(receive: (entries: readonly FileEntry[] | undefined) => void) {
    let pending: Promise<readonly FileEntry[]> | undefined
    const refresh = () => {
      if (this.disposed) return receive([])
      const read = this.search()
      pending = read
      const publish = (entries?: readonly FileEntry[]) => {
        if (!this.disposed && pending === read) receive(entries)
      }
      void read.then(publish, () => publish())
    }
    if (!this.disposed) this.searches.add(refresh)
    refresh()
    return () => {
      if (!this.searches.delete(refresh)) return
      pending = undefined
      if (!this.searches.size && this.scan) this.invalidateSearch()
    }
  }

  open(path: string) {
    return this.load(path)
  }

  reload() {
    this.clearError()
    this.changed()
  }

  back() {
    if (this.current.preview) return this.closePreview()
    const path = this.previous.at(-1)
    if (path) return this.load(path, Direction.Back)
  }

  forward() {
    const path = this.next.at(-1)
    if (path) return this.load(path, Direction.Forward)
  }

  closePreview() {
    return this.load(this.current.path)
  }

  setFilter(filter: string) {
    this.update({ filter, entries: visible(this.all, filter, this.current.sort) })
  }

  setSort(sort: Sort) {
    this.update({ sort, entries: visible(this.all, this.current.filter, sort) })
  }

  setView(view: View) {
    this.update({ view })
  }

  clearError() {
    this.update({ error: undefined })
  }

  get canCreate() {
    return this.port.create !== undefined
  }

  get canRename() {
    return this.port.rename !== undefined
  }

  canRemove(entry: FileEntry) {
    return this.remover(entry) !== undefined
  }

  private remover(entry: FileEntry) {
    return entry.kind === Kind.File ? this.port.removeFile : this.port.removeFolder
  }

  create(name: string, kind: FileEntry['kind'], text?: string) {
    const { create } = this.port
    if (!create) return Promise.resolve(false)
    return this.mutate(() => create(this.current.path, name, kind, text))
  }

  rename(entry: FileEntry, name: string) {
    const { rename } = this.port
    if (!rename) return Promise.resolve(false)
    return this.mutate(() => rename(entry, name))
  }

  remove(entry: FileEntry) {
    const remove = this.remover(entry)
    if (!remove) return Promise.resolve(false)
    return this.mutate(() => remove(entry))
  }

  async dispose() {
    if (this.disposed) return
    this.disposed = true
    this.request++
    this.listeners.clear()
    this.invalidateSearch()
    this.searches.clear()
    await this.port.dispose()
    await this.watching
  }

  private update(fields: Partial<FilesState>) {
    if (this.disposed) return
    this.current = { ...this.current, ...fields }
    for (const listener of this.listeners) listener(this.current)
  }

  private invalidateSearch() {
    this.scan?.abort()
    this.scan = undefined
    this.index = undefined
    for (const refresh of this.searches) refresh()
  }

  private watchEnded(watchWarning?: string) {
    this.watching = undefined
    if (this.disposed) return
    this.invalidateSearch()
    if (watchWarning) this.update({ watchWarning })
  }

  private changed() {
    this.invalidateSearch()
    this.dirty = true
    this.refresh()
  }

  private refresh() {
    if (this.disposed || !this.dirty || this.loading || this.current.saving) return
    const { path, preview } = this.current
    void this.load(preview?.entry.path ?? path, undefined, true)
  }

  private async mutate(work: () => Promise<void>) {
    if (this.disposed || this.current.saving) return false
    this.request++
    this.loading = false
    this.update({ saving: true, error: undefined })
    try {
      await work()
    } catch (error) {
      this.update({ saving: false, error: fileError(error) })
      this.refresh()
      return false
    }
    this.invalidateSearch()
    this.update({ saving: false, filter: '' })
    await this.load(this.current.path)
    return true
  }

  private record(path: string, direction?: Direction) {
    if (path === this.current.path) return
    if (direction === Direction.Back) {
      this.previous.pop()
      this.next.push(this.current.path)
      return
    }
    if (direction === Direction.Forward) this.next.pop()
    else this.next.length = 0
    this.previous.push(this.current.path)
  }

  private async load(target: string, direction?: Direction, refresh = false) {
    if (this.disposed || this.current.saving) return
    const request = ++this.request
    this.loading = true
    this.dirty = false
    try {
      const file = (await this.port.kind(target)) === Kind.File
      const path = file ? target.slice(0, target.lastIndexOf('/')) : target
      const entries = await this.port.list(path)
      const home = path === HOME_PATH ? entries : await this.port.list(HOME_PATH)
      const preview = file ? await this.preview(entries, target) : undefined
      const places = await this.places(home, path)
      if (this.request !== request) return
      this.record(path, direction)
      this.all = entries
      const filter = refresh ? this.current.filter : ''
      this.update({
        path,
        places,
        preview,
        filter,
        entries: visible(entries, filter, this.current.sort),
        canBack: Boolean(preview) || this.previous.length > 0,
        canForward: this.next.length > 0,
        error: refresh ? this.current.error : undefined,
      })
    } catch (error) {
      if (this.request !== request) return
      this.update({ error: fileError(error) })
      if (refresh && target !== HOME_PATH) {
        const fallback = target === this.current.path ? HOME_PATH : this.current.path
        void this.load(fallback, undefined, true)
      }
    } finally {
      if (this.request === request) {
        this.loading = false
        this.refresh()
      }
    }
  }

  private async places(home: readonly FileEntry[], path: string) {
    const places = [HOME_PATH].concat(
      home.filter((item) => item.kind === Kind.Directory).map((item) => item.path),
    )
    if (places.includes(this.start)) return places
    const pinned =
      path === this.start ||
      (await this.port.kind(this.start).catch(() => undefined)) === Kind.Directory
    if (pinned) places.push(this.start)
    return places
  }

  private async preview(entries: readonly FileEntry[], target: string): Promise<Preview> {
    const entry = entries.find((item) => item.path === target)
    if (!entry) throw new Error('This file no longer exists.')
    return { entry, text: await this.port.read(target) }
  }
}
