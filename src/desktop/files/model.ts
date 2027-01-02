import {
  type DesktopFiles,
  type FileEntry,
  fileError,
  HOME_PATH,
  isInvalidFolder,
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
const Load = {
  Open: 'open',
  Back: 'back',
  Forward: 'forward',
  Watch: 'watch',
  Reload: 'reload',
} as const
type Load = (typeof Load)[keyof typeof Load]
type Refresh = typeof Load.Watch | typeof Load.Reload

interface OpenRequest {
  current(): boolean
  readonly folder: boolean
  readonly report?: (message: string) => void
}

export class FilesModel {
  private readonly listeners = new Set<Listener>()
  private readonly searches = new Set<() => void>()
  private readonly previous: string[] = []
  private readonly next: string[] = []
  private watching?: Promise<void>
  private all: readonly FileEntry[] = []
  private index?: Promise<readonly FileEntry[]>
  private scan?: AbortController
  private loading?: { mode: Load; demand?: Refresh }
  private dirty?: Refresh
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
    this.refresh()
    return () => {
      this.listeners.delete(listener)
      if (this.listeners.size || this.loading?.mode !== Load.Watch) return
      this.preserveRefresh()
      this.loading = undefined
      this.refresh()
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

  open(path: string, request?: OpenRequest) {
    return this.load(path, Load.Open, request)
  }

  reload() {
    this.clearError()
    this.dirty = Load.Reload
    this.changed()
  }

  back() {
    if (this.current.preview) return this.closePreview()
    const path = this.previous.at(-1)
    if (path) return this.load(path, Load.Back)
  }

  forward() {
    const path = this.next.at(-1)
    if (path) return this.load(path, Load.Forward)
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

  get download() {
    return this.port.download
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
    this.loading = undefined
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
    this.dirty ??= Load.Watch
    this.refresh()
  }

  // A new listing can satisfy an interrupted refresh. Keep the demand until it succeeds.
  private preserveRefresh() {
    if (this.dirty !== Load.Reload) this.dirty = this.loading?.demand ?? this.dirty
  }

  private refresh() {
    if (this.disposed || !this.dirty || this.loading || this.current.saving) return
    if (!this.listeners.size && this.dirty === Load.Watch) return
    const { path, preview } = this.current
    void this.load(preview?.entry.path ?? path, this.dirty)
  }

  private async mutate(work: () => Promise<void>) {
    if (this.disposed || this.current.saving) return false
    this.preserveRefresh()
    this.loading = undefined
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

  private record(path: string, mode: Load) {
    if (path === this.current.path) return
    if (mode === Load.Back) {
      this.previous.pop()
      this.next.push(this.current.path)
      return
    }
    if (mode === Load.Forward) this.next.pop()
    if (mode === Load.Open) this.next.length = 0
    this.previous.push(this.current.path)
  }

  private navigation(path: string, preview?: Preview) {
    // A fallback or a skipped entry can expose the current folder on either stack.
    while (this.previous.at(-1) === path) this.previous.pop()
    while (this.next.at(-1) === path) this.next.pop()
    return {
      canBack: Boolean(preview) || this.previous.length > 0,
      canForward: this.next.length > 0,
    }
  }

  private skipInvalidFolder(mode: typeof Load.Back | typeof Load.Forward) {
    const history = mode === Load.Back ? this.previous : this.next
    history.pop()
    const navigation = this.navigation(this.current.path, this.current.preview)
    const target = history.at(-1)
    if (target) return this.load(target, mode)
    this.update(navigation)
  }

  private retainEntries(path: string, listing: readonly FileEntry[]) {
    if (path !== this.current.path || !this.all.length || !listing.length) return listing
    // A path keeps its row, but an open edit must keep its original inode.
    const previous = new Map<string, FileEntry>()
    for (const entry of this.all) previous.set(entry.path, entry)
    return listing.map((entry) => {
      const old = previous.get(entry.path)
      if (old?.ino === entry.ino && old.kind === entry.kind && old.name === entry.name) return old
      return entry
    })
  }

  private async load(
    target: string,
    mode: Load = Load.Open,
    open?: OpenRequest,
  ): Promise<FilesState | undefined> {
    if (this.disposed || this.current.saving) return
    this.preserveRefresh()
    const request = { mode, demand: this.dirty }
    this.loading = request
    this.dirty = undefined
    const active = () => this.loading === request && (!open || open.current())
    const refresh = mode === Load.Watch || mode === Load.Reload
    const history = mode === Load.Back || mode === Load.Forward
    const folder = history || (refresh && target === this.current.path)
    let listedTarget = false
    try {
      // History contains only folders. Never preview a file that replaced one.
      const file = !folder && (await this.port.kind(target)) === Kind.File
      if (!active()) return
      if (file && open?.folder) throw new Error('This item is not a folder.')
      const path = file ? target.slice(0, target.lastIndexOf('/')) : target
      const listing = await this.port.list(path)
      listedTarget = true
      if (!active()) return
      const home = path === HOME_PATH ? listing : await this.port.list(HOME_PATH)
      if (!active()) return
      const entries = this.retainEntries(path, listing)
      const preview = file ? await this.preview(entries, target) : undefined
      if (!active()) return
      const places = await this.places(home, path)
      if (!active()) return
      if (!refresh) this.record(path, mode)
      this.loading = undefined
      this.all = entries
      const filter = refresh ? this.current.filter : ''
      this.update({
        path,
        places,
        preview,
        filter,
        entries: visible(entries, filter, this.current.sort),
        ...this.navigation(path, preview),
        error: refresh ? this.current.error : undefined,
      })
      return this.current
    } catch (error) {
      if (!active()) return
      // A failed Places lookup says nothing about the target folder.
      const invalid = !listedTarget && isInvalidFolder(error)
      if (!refresh) this.preserveRefresh()
      if (open?.report) {
        open.report(fileError(error))
        return
      }
      if (invalid && history) return this.skipInvalidFolder(mode)
      this.update({ error: fileError(error) })
      if (!refresh || this.loading !== request || target === HOME_PATH) return
      if (target !== this.current.path) return this.load(this.current.path, mode)
      if (invalid) return this.load(HOME_PATH, mode)
    } finally {
      if (this.loading === request && open && !open.current()) this.preserveRefresh()
      if (this.loading === request) this.loading = undefined
      this.refresh()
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
