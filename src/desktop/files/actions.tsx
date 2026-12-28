import { Show, onSettled } from 'solid-js'
import FilePlus2 from '@lucide/solid/icons/file-plus-corner'
import FolderPlus from '@lucide/solid/icons/folder-plus'
import Pencil from '@lucide/solid/icons/pencil'
import Trash2 from '@lucide/solid/icons/trash'
import { type FileEntry, Kind } from '../../session/home/files'
import type { FilesModel } from './model'

export const Action = {
  File: 'New file',
  Folder: 'New folder',
  Rename: 'Rename',
  Delete: 'Delete',
} as const

export type Edit =
  | { action: typeof Action.File | typeof Action.Folder }
  | { action: typeof Action.Rename | typeof Action.Delete; entry: FileEntry }

export type Begin = (edit: Edit) => void

function removable(model: FilesModel, entry?: FileEntry) {
  if (entry && model.canRemove(entry)) return entry
}

export function Actions(props: { model: FilesModel; entry?: FileEntry; begin: Begin }) {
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

function submit(model: FilesModel, edit: Edit, name: string, text: string) {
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

export function EditForm(props: {
  edit: Edit
  model: FilesModel
  error?: string
  saving: boolean
  begin: Begin
  close: () => void
}) {
  let name: HTMLInputElement | undefined
  let content: HTMLTextAreaElement | undefined
  let cancel!: HTMLButtonElement
  const entry = () => ('entry' in props.edit ? props.edit.entry : undefined)
  const deleting = () => props.edit.action === Action.Delete
  const label = () => (entry() ? props.edit.action : 'Create')

  onSettled(() => {
    if (name) name.select()
    else cancel.focus()
  })

  function save(event: SubmitEvent) {
    event.preventDefault()
    if (props.saving) return
    const form = event.currentTarget as HTMLFormElement
    void submit(props.model, props.edit, name?.value ?? '', content?.value ?? '').then((done) => {
      if (done && form.isConnected) props.close()
    })
  }

  return (
    <div class='wf-shade'>
      <form class='wf-form' role='dialog' aria-label={props.edit.action} onSubmit={save}>
        <strong>{props.edit.action}</strong>
        <Show
          when={deleting()}
          fallback={
            <>
              <input
                aria-label='Name'
                placeholder='Name'
                required
                autocomplete='off'
                autocapitalize='off'
                spellcheck='false'
                ref={(el) => {
                  name = el
                }}
                defaultValue={entry()?.name ?? ''}
              />
              <Show when={props.edit.action === Action.File}>
                <textarea
                  aria-label='File contents'
                  placeholder='File contents (optional)'
                  rows={4}
                  ref={(el) => {
                    content = el
                  }}
                />
              </Show>
            </>
          }
        >
          <p>
            Permanently delete <bdi>“{entry()?.name}”</bdi>
            {entry()?.kind === Kind.Directory ? ' and all its contents' : ''}?
          </p>
        </Show>
        <Show when={props.error}>
          <p role='alert'>{props.error}</p>
        </Show>
        <div class='wf-buttons'>
          <Show when={!deleting() && removable(props.model, entry())}>
            {(item) => (
              <button
                type='button'
                class='wf-remove'
                disabled={props.saving}
                onClick={() => props.begin({ action: Action.Delete, entry: item() })}
              >
                <Trash2 size={15} /> Delete
              </button>
            )}
          </Show>
          <button
            type='button'
            ref={(el) => {
              cancel = el
            }}
            disabled={props.saving}
            onClick={() => props.close()}
          >
            Cancel
          </button>
          <button type='submit' disabled={props.saving}>
            {label()}
          </button>
        </div>
      </form>
    </div>
  )
}
