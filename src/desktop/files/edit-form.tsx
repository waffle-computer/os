import { Show, onSettled } from 'solid-js'
import Trash2 from '@lucide/solid/icons/trash'
import { Kind } from '../../session/home/files'
import type { FilesModel } from './model'
import { Action, type Begin, type Edit, removable, submit } from './utils/edit'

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
