import type { PromptFilesystem } from '@waffle-os/prompt'
import {
  Errno,
  FileSizeLimitError,
  type RootedFilesystem,
  type RuntimeFilesystem,
  type VfsPathStat,
} from '@waffle-os/runtime'
import { decode, errno, Kind, ROOT_OPTIONS, stat } from '../disk'
import { withPageTurns } from '../page-turn'
import { DIRECTORY, HOME } from '../storage'

export { createPrompt } from '@waffle-os/prompt'

type Entry = NonNullable<Awaited<ReturnType<PromptFilesystem['lookup']>>>
type Children = Extract<Entry, { kind: 'dir' }>['children']
type Child = Children extends Map<string, infer T> ? T : never
const PAGE = 16
const MAX_CHILDREN = 20_000
const NS_PER_MS = 1_000_000
const DEVICE = 'device'

function relative(path: string) {
  if (path === HOME) return '.'
  if (!path.startsWith(HOME + '/')) return
  const name = path.slice(HOME.length + 1)
  if (name.split('/').some((part) => !part || part === '.' || part === '..')) return
  return name
}

async function metadata(root: RootedFilesystem, path: string, entry: VfsPathStat): Promise<Child> {
  const identity = {
    ino: Number(entry.ino),
    mtime: Number(entry.mtimeNs) / NS_PER_MS,
    ctime: Number(entry.ctimeNs) / NS_PER_MS,
  }
  if (entry.kind === Kind.Directory) return { ...identity, kind: DIRECTORY }
  if (entry.kind === Kind.Link)
    return { ...identity, kind: Kind.Link, target: decode(await root.readlink(path)) }
  if (entry.kind === DEVICE) throw new Error('Unsupported device in prompt directory')
  return { ...identity, kind: entry.kind }
}

async function children(
  root: RootedFilesystem,
  path: string,
  signal: AbortSignal,
  next: () => Promise<void>,
) {
  const entries: Children = new Map()
  for await (const page of root.readdir(path, { pageEntries: PAGE })) {
    if (entries.size + page.length > MAX_CHILDREN) throw new Error('Prompt directory too large')
    signal.throwIfAborted()
    // A rooted listing and its stats can all resolve in microtasks. Let key events and
    // terminal output run before reading the next page of a large directory.
    if (entries.size) await next()
    const listed = await Promise.all(
      Array.from(page, async (item) => {
        const name = decode(item.name)
        const file = path === '.' ? name : path + '/' + name
        const entry = await root.stat(file, { follow: false })
        if (entry.ino !== item.ino) throw new Error('Prompt directory changed')
        if (entry.kind === DEVICE) return
        return { name, info: await metadata(root, file, entry) }
      }),
    )
    for (const child of listed) if (child) entries.set(child.name, child.info)
  }
  return entries
}

/** The guest can print an arbitrary path, including a gitdir outside its project. */
export async function promptFiles(
  fs: Pick<RuntimeFilesystem, 'root'>,
  lifetime: AbortSignal,
  waitForEdits?: (signal: AbortSignal) => Promise<void>,
): Promise<PromptFilesystem> {
  const root = await fs.root(HOME, ROOT_OPTIONS)
  if (lifetime.aborted) {
    await root.close()
    lifetime.throwIfAborted()
  }
  lifetime.addEventListener('abort', () => void root.close().catch(() => {}), { once: true })
  return {
    async lookup(path, signal = lifetime) {
      const name = relative(path)
      if (!name) return
      signal.throwIfAborted()
      const entry = await stat(root, name)
      if (!entry) return
      const info = await metadata(root, name, entry)
      if (info.kind !== DIRECTORY) return info
      const entries = await withPageTurns(signal, (next) =>
        children(root, name, signal, async () => {
          await next()
          await waitForEdits?.(signal)
        }),
      )
      return { ...info, children: entries }
    },
    async readFile(path, options) {
      const name = relative(path)
      if (!name) return
      lifetime.throwIfAborted()
      try {
        return (await root.readFile(name, options)).bytes
      } catch (error) {
        if (errno(error) === Errno.ENOENT) return
        // Rooted reads report ERANGE. The provider retries large files using the
        // page filesystem's FileSizeLimitError contract.
        if (errno(error) !== Errno.ERANGE || options?.maxBytes === undefined) throw error
        const entry = await root.stat(name, { follow: false })
        throw new FileSizeLimitError(path, Number(entry.size), options.maxBytes)
      }
    },
  }
}
