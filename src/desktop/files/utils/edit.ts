import { type FileEntry, Kind } from '../../../session/home/files'
import type { FilesModel } from '../model'

export const Action = {
  Options: 'File actions',
  File: 'New file',
  Folder: 'New folder',
  Rename: 'Rename',
  Delete: 'Delete',
} as const

export type Edit =
  | { action: typeof Action.File | typeof Action.Folder }
  | { action: typeof Action.Rename | typeof Action.Delete; entry: FileEntry }

export type Selection = Edit | { action: typeof Action.Options; entry: FileEntry }
export type Begin = (edit: Selection) => void

export function removable(model: FilesModel, entry?: FileEntry) {
  if (entry && model.canRemove(entry)) return entry
}

export function submit(model: FilesModel, edit: Edit, name: string, text: string) {
  switch (edit.action) {
    case Action.File:
      return model.create(name, Kind.File, text)
    case Action.Folder:
      return model.create(name, Kind.Directory)
    case Action.Rename:
      return model.rename(edit.entry, name)
    case Action.Delete:
      return model.remove(edit.entry)
  }
}
