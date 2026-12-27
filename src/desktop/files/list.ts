import { type DesktopFiles, type FileEntry, HOME_PATH, Kind } from '../../session/home/files'

export const View = { Grid: 'grid', List: 'list' } as const
export type View = (typeof View)[keyof typeof View]
export const Sort = { Name: 'Name A–Z', Reverse: 'Name Z–A', Type: 'Type' } as const
export type Sort = (typeof Sort)[keyof typeof Sort]

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

export function fileType(entry: FileEntry) {
  if (entry.kind === Kind.Directory) return 'Folder'
  const dot = entry.name.lastIndexOf('.')
  if (dot <= 0 || dot === entry.name.length - 1) return 'File'
  return entry.name.slice(dot + 1).toUpperCase()
}

export function visible(entries: readonly FileEntry[], filter: string, sort: Sort) {
  const query = filter.toLowerCase()
  const matches = entries.filter((entry) => entry.name.toLowerCase().includes(query))
  matches.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === Kind.Directory ? -1 : 1
    if (sort === Sort.Type) {
      const type = collator.compare(fileType(a), fileType(b))
      if (type) return type
    }
    const byName = collator.compare(a.name, b.name)
    return sort === Sort.Reverse ? -byName : byName
  })
  return matches
}

/** Read names only. The command panel owns fuzzy matching and ranking. */
export async function homeTree(port: DesktopFiles, signal: AbortSignal) {
  const result: FileEntry[] = []
  const folders: string[] = [HOME_PATH]
  signal.throwIfAborted()
  for (const path of folders) {
    const entries = await port.list(path)
    signal.throwIfAborted()
    for (const entry of entries) {
      result.push(entry)
      if (entry.kind === Kind.Directory) folders.push(entry.path)
    }
  }
  return result
}
