import { Braces, Ellipsis, FileCode2, FileText, Folder, Trash2, X } from '@lucide/solid'
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  onSettled,
  Show,
  Switch,
} from 'solid-js'
import { type FileEntry, Kind } from '../../session/home/files'
import { Action, Actions, type Begin, type Edit, EditForm } from './actions'
import { fileType } from './list'
import type { FilesModel, FilesState } from './model'
import { Places, Toolbar } from './navigation'
import './files.css'

const Key = { Escape: 'Escape', Rename: 'F2', Delete: 'Delete' } as const

function Glyph(props: { entry: FileEntry }) {
  return (
    <Switch
      fallback={
        <span class='wf-sheet'>
          <FileText size={23} />
        </span>
      }
    >
      <Match when={props.entry.kind === Kind.Directory}>
        <span class='wf-folder'>
          <Folder size={18} />
        </span>
      </Match>
      <Match when={props.entry.name.endsWith('.json')}>
        <span class='wf-sheet wf-json'>
          <Braces size={23} />
        </span>
      </Match>
      <Match when={props.entry.name.endsWith('.ts')}>
        <span class='wf-sheet wf-code'>
          <FileCode2 size={23} />
        </span>
      </Match>
    </Switch>
  )
}

function Item(props: { entry: FileEntry; model: FilesModel; begin: Begin }) {
  const canRemove = () => props.model.canRemove(props.entry)
  const canEdit = () => props.model.canRename || canRemove()
  function edit() {
    const action = props.model.canRename ? Action.Rename : Action.Delete
    props.begin({ action, entry: props.entry })
  }
  function shortcut(event: KeyboardEvent) {
    if (event.isComposing) return
    if (event.key === Key.Rename && props.model.canRename) edit()
    if (event.key === Key.Delete && canRemove())
      props.begin({ action: Action.Delete, entry: props.entry })
  }

  return (
    <li
      onContextMenu={(event) => {
        if (!canEdit()) return
        event.preventDefault()
        edit()
      }}
    >
      <button
        class='wf-open'
        title={props.entry.name}
        aria-label={props.entry.name}
        onClick={() => void props.model.open(props.entry.path)}
        onKeyDown={shortcut}
      >
        <Glyph entry={props.entry} />
        <bdi>{props.entry.name}</bdi>
        <span class='wf-type'>{fileType(props.entry)}</span>
      </button>
      <Show when={canEdit()}>
        <button
          class='wf-more'
          aria-label={(props.model.canRename ? 'Actions for ' : 'Delete ') + props.entry.name}
          title={props.model.canRename ? 'File actions' : Action.Delete}
          onClick={edit}
        >
          <Show when={props.model.canRename} fallback={<Trash2 size={16} />}>
            <Ellipsis size={16} />
          </Show>
        </button>
      </Show>
    </li>
  )
}

export function FilesApp(props: { model: FilesModel }) {
  const model = createMemo(() => props.model)
  const [state, setState] = createSignal(() => model().state)
  const [edit, setEdit] = createSignal<Edit>()
  const [searching, setSearching] = createSignal(false)
  let previousFocus: HTMLElement | null = null

  function reset(next: FilesState) {
    previousFocus = null
    setEdit(undefined)
    setSearching(Boolean(next.filter))
  }

  createEffect(model, (current) => {
    let location: FilesState | undefined
    return current.subscribe((next) => {
      if (location?.path !== next.path || location.preview?.entry.path !== next.preview?.entry.path)
        reset(next)
      location = next
      setState(next)
    })
  })

  function toggle() {
    model().setFilter('')
    setSearching((value) => !value)
  }

  function begin(next: Edit) {
    if (!edit() && document.activeElement instanceof HTMLElement)
      previousFocus = document.activeElement
    model().clearError()
    setEdit(next)
  }

  function close() {
    if (model().state.saving) return
    model().clearError()
    setEdit(undefined)
    onSettled(() => {
      previousFocus?.focus({ preventScroll: true })
    })
  }

  function escape(event: KeyboardEvent) {
    if (event.key !== Key.Escape || event.isComposing) return
    if (edit()) return close()
    if (searching()) return toggle()
    if (state().preview) void model().closePreview()
  }

  const count = () => state().entries.length
  return (
    <div class='w-files' onKeyDown={escape}>
      <div class='wf-shell' inert={Boolean(edit())}>
        <Places model={model()} state={state()} />
        <div class='wf-directory'>
          <Toolbar model={model()} state={state()} searching={searching()} toggle={toggle} />
          <Show when={state().error && !edit()}>
            <div class='wf-error' role='alert'>
              {state().error}
              <button aria-label='Dismiss error' onClick={() => model().clearError()}>
                <X size={15} />
              </button>
            </div>
          </Show>
          <Show
            when={state().preview}
            fallback={
              <ul class='wf-items' data-view={state().view} aria-label='Folder contents'>
                <For
                  each={state().entries}
                  keyed={(entry) => entry.path}
                  fallback={
                    <li class='wf-empty'>
                      {state().filter ? 'No matching files' : 'This folder is empty'}
                    </li>
                  }
                >
                  {(entry) => <Item entry={entry()} model={model()} begin={begin} />}
                </For>
              </ul>
            }
          >
            {(preview) => (
              <div class='wf-preview'>
                <strong>
                  <bdi>{preview().entry.name}</bdi>
                </strong>
                <pre>{preview().text}</pre>
              </div>
            )}
          </Show>
          <div class='wf-status'>
            <bdi>{state().preview?.entry.path ?? state().path}</bdi>
            <Show when={!state().preview}>
              <span aria-live='polite'>
                {count()} {count() === 1 ? 'item' : 'items'}
              </span>
            </Show>
            <Actions model={model()} entry={state().preview?.entry} begin={begin} />
          </div>
        </div>
      </div>
      <Show when={edit()} keyed>
        {(current) => (
          <EditForm
            edit={current}
            model={model()}
            saving={state().saving}
            error={state().error}
            begin={begin}
            close={close}
          />
        )}
      </Show>
    </div>
  )
}
