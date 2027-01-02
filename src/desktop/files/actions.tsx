import { Show } from 'solid-js'
import FilePlus2 from '@lucide/solid/icons/file-plus-corner'
import FolderPlus from '@lucide/solid/icons/folder-plus'
import Download from '@lucide/solid/icons/download'
import type { useDownload } from './use-download'
import Pencil from '@lucide/solid/icons/pencil'
import Trash2 from '@lucide/solid/icons/trash'
import type { FileEntry } from '../../session/home/files'
import type { FilesModel } from './model'
import { Action, type Begin, removable } from './utils/edit'

export function Actions(props: {
  model: FilesModel
  entry?: FileEntry
  begin: Begin
  download: ReturnType<typeof useDownload>
}) {
  return (
    <Show when={props.entry ?? props.model.canCreate}>
      <div class='wf-actions'>
        <Show when={!props.entry && props.model.canCreate}>
          <button
            aria-label={Action.File}
            title={Action.File}
            onClick={() => props.begin({ action: Action.File })}
          >
            <FilePlus2 size={16} />
          </button>
          <button
            aria-label={Action.Folder}
            title={Action.Folder}
            onClick={() => props.begin({ action: Action.Folder })}
          >
            <FolderPlus size={16} />
          </button>
        </Show>
        <Show when={props.model.download && props.entry}>
          {(entry) => (
            <button
              aria-label='Download'
              title='Download'
              disabled={Boolean(props.download.state())}
              onClick={() => void props.download.start(entry())}
            >
              <Download size={15} />
            </button>
          )}
        </Show>
        <Show when={props.model.canRename && props.entry}>
          {(entry) => (
            <button
              aria-label={Action.Rename}
              title={Action.Rename}
              onClick={() => props.begin({ action: Action.Rename, entry: entry() })}
            >
              <Pencil size={15} />
            </button>
          )}
        </Show>
        <Show when={removable(props.model, props.entry)}>
          {(entry) => (
            <button
              aria-label={Action.Delete}
              title={Action.Delete}
              onClick={() => props.begin({ action: Action.Delete, entry: entry() })}
            >
              <Trash2 size={15} />
            </button>
          )}
        </Show>
      </div>
    </Show>
  )
}
