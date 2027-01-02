import { onSettled, Show } from 'solid-js'
import Download from '@lucide/solid/icons/download'
import Pencil from '@lucide/solid/icons/pencil'
import Trash from '@lucide/solid/icons/trash'
import type { FileEntry } from '../../session/home/files'
import type { FilesModel } from './model'
import { Action, type Begin } from './utils/edit'

export function FileOptions(props: {
  model: FilesModel
  entry: FileEntry
  begin: Begin
  close: () => void
  download: () => void
  busy: boolean
}) {
  let dialog!: HTMLDivElement
  onSettled(() => dialog.querySelector<HTMLButtonElement>('button:enabled')?.focus())

  return (
    <div class='wf-shade'>
      <div
        class='wf-form wf-options'
        role='dialog'
        aria-label={Action.Options}
        ref={(el) => {
          dialog = el
        }}
      >
        <strong>
          <bdi>{props.entry.name}</bdi>
        </strong>
        <Show when={props.model.download}>
          <button disabled={props.busy} onClick={() => props.download()}>
            <Download size={16} /> Download
          </button>
        </Show>
        <Show when={props.model.canRename}>
          <button onClick={() => props.begin({ action: Action.Rename, entry: props.entry })}>
            <Pencil size={16} /> Rename
          </button>
        </Show>
        <Show when={props.model.canRemove(props.entry)}>
          <button onClick={() => props.begin({ action: Action.Delete, entry: props.entry })}>
            <Trash size={16} /> Delete
          </button>
        </Show>
        <button onClick={() => props.close()}>Cancel</button>
      </div>
    </div>
  )
}
