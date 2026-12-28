import Braces from '@lucide/solid/icons/braces'
import Ellipsis from '@lucide/solid/icons/ellipsis'
import FileCode2 from '@lucide/solid/icons/file-code-corner'
import FileText from '@lucide/solid/icons/file-text'
import Folder from '@lucide/solid/icons/folder'
import Trash2 from '@lucide/solid/icons/trash'
import X from '@lucide/solid/icons/x'
import {
  createEffect,
  createMemo,
  createSignal,
  createStore,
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
import type { BindFileItem } from './shortcuts'
import './files.css'

const ESCAPE = 'Escape'

interface FilesProps {
  model: FilesModel
  bindItem: BindFileItem
}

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

function Item(props: FilesProps & { entry: FileEntry; begin: Begin }) {
  let button!: HTMLButtonElement
  const canRemove = () => props.model.canRemove(props.entry)
  const canEdit = () => props.model.canRename || canRemove()
  function edit(action: typeof Action.Rename | typeof Action.Delete) {
    if (action === Action.Rename ? !props.model.canRename : !canRemove()) return false
    props.begin({ action, entry: props.entry })
    return true
  }
  const menu = () => edit(props.model.canRename ? Action.Rename : Action.Delete)
  onSettled(() =>
    props.bindItem(button, {
      rename: () => edit(Action.Rename),
      remove: () => edit(Action.Delete),
    }),
  )

  return (
    <li
      onContextMenu={(event) => {
        if (!canEdit()) return
        event.preventDefault()
        menu()
      }}
    >
      <button
        class='wf-open'
        title={props.entry.name}
        aria-label={props.entry.name}
        onClick={() => void props.model.open(props.entry.path)}
        ref={(el) => {
          button = el
        }}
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
          onClick={menu}
        >
          <Show when={props.model.canRename} fallback={<Trash2 size={16} />}>
            <Ellipsis size={16} />
          </Show>
        </button>
      </Show>
    </li>
  )
}

/** The host can restore focus after mounting a previously open preview. */
export function focusFiles(root: HTMLElement) {
  const preview = root.querySelector<HTMLElement>('.wf-preview')
  const target = preview && !preview.closest('[inert]') ? preview : root
  target.focus({ preventScroll: true })
}

function Preview(props: { name: string; text: string; canFocus?: () => boolean }) {
  let element!: HTMLElement
  onSettled(() => {
    const doc = element.ownerDocument
    if (!element.isConnected || !doc.hasFocus() || props.canFocus?.() === false) return
    // Removing the file button leaves focus on the body. Respect a newer focus choice.
    const { activeElement, body } = doc
    if (activeElement === body || activeElement?.contains(element))
      element.focus({ preventScroll: true })
  })
  return (
    <section
      class='wf-preview'
      aria-label={props.name}
      tabindex={-1}
      ref={(node) => {
        element = node
      }}
    >
      <strong>
        <bdi>{props.name}</bdi>
      </strong>
      <pre>{props.text}</pre>
    </section>
  )
}

export function FilesApp(props: FilesProps & { canFocusPreview?: () => boolean }) {
  const model = createMemo(() => props.model)
  // Track state fields separately and leave captured entries as immutable snapshots.
  const [state, setState] = createStore<FilesState>(() => model().state, null, { shallow: true })
  const [edit, setEdit] = createSignal<Edit>()
  const [searching, setSearching] = createSignal(false)
  let previousFocus: HTMLElement | null = null
  let searchButton: HTMLButtonElement | undefined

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
      setState(() => next)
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

  function dismissFilter(event: KeyboardEvent) {
    const doc = searchButton?.ownerDocument
    if (
      doc?.hasFocus() &&
      doc.activeElement === event.target &&
      doc.activeElement?.matches('input[type=search]') &&
      props.canFocusPreview?.() !== false
    ) {
      event.preventDefault()
      searchButton?.focus({ preventScroll: true })
    }
    toggle()
  }

  function escape(event: KeyboardEvent) {
    if (event.key !== ESCAPE || event.isComposing) return
    if (edit()) return close()
    if (searching()) return dismissFilter(event)
    if (state.preview) void model().closePreview()
  }

  const count = () => state.entries.length
  return (
    <div class='w-files' onKeyDown={escape}>
      <div class='wf-shell' inert={Boolean(edit())}>
        <Places model={model()} state={state} />
        <div class='wf-directory'>
          <Toolbar
            model={model()}
            state={state}
            searching={searching()}
            toggle={toggle}
            searchRef={(button) => {
              searchButton = button
            }}
          />
          <Show when={state.watchWarning}>
            <div class='wf-error' role='status'>
              {state.watchWarning}
            </div>
          </Show>
          <Show when={state.error && !edit()}>
            <div class='wf-error' role='alert'>
              {state.error}
              <button aria-label='Dismiss error' onClick={() => model().clearError()}>
                <X size={15} />
              </button>
            </div>
          </Show>
          <Show
            when={state.preview}
            fallback={
              <ul class='wf-items' data-view={state.view} aria-label='Folder contents'>
                <For
                  each={state.entries}
                  keyed={(entry) => entry.path}
                  fallback={
                    <li class='wf-empty'>
                      {state.filter ? 'No matching files' : 'This folder is empty'}
                    </li>
                  }
                >
                  {(entry) => (
                    <Item entry={entry()} model={model()} bindItem={props.bindItem} begin={begin} />
                  )}
                </For>
              </ul>
            }
          >
            {(preview) => (
              <Preview
                name={preview().entry.name}
                text={preview().text}
                canFocus={props.canFocusPreview}
              />
            )}
          </Show>
          <div class='wf-status'>
            <bdi>{state.preview?.entry.path ?? state.path}</bdi>
            <Show when={!state.preview}>
              <span aria-live='polite'>
                {count()} {count() === 1 ? 'item' : 'items'}
              </span>
            </Show>
            <Actions model={model()} entry={state.preview?.entry} begin={begin} />
          </div>
        </div>
      </div>
      <Show when={edit()} keyed>
        {(current) => (
          <EditForm
            edit={current}
            model={model()}
            saving={state.saving}
            error={state.error}
            begin={begin}
            close={close}
          />
        )}
      </Show>
    </div>
  )
}
