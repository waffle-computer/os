import { ToggleGroup } from '@kobalte/core/toggle-group'
import ArrowDownWideNarrow from '@lucide/solid/icons/arrow-down-wide-narrow'
import ChevronLeft from '@lucide/solid/icons/chevron-left'
import ChevronRight from '@lucide/solid/icons/chevron-right'
import Download from '@lucide/solid/icons/download'
import FileText from '@lucide/solid/icons/file-text'
import Folder from '@lucide/solid/icons/folder'
import FolderCode from '@lucide/solid/icons/folder-code'
import FolderGit2 from '@lucide/solid/icons/folder-git-2'
import House from '@lucide/solid/icons/house'
import Image from '@lucide/solid/icons/image'
import LayoutGrid from '@lucide/solid/icons/layout-grid'
import List from '@lucide/solid/icons/list'
import RefreshCw from '@lucide/solid/icons/refresh-cw'
import Search from '@lucide/solid/icons/search'
import X from '@lucide/solid/icons/x'
import { createMemo, For, onSettled, Show } from 'solid-js'
import { HOME_PATH } from '../../session/home/files'
import { Sort, View } from './list'
import type { FilesModel, FilesState } from './model'

interface NavigationProps {
  state: FilesState
  model: FilesModel
}

function placeIcon(path: string) {
  const size = 17
  switch (path) {
    case HOME_PATH:
      return <House size={size} />
    case '~/Projects':
      return <FolderCode size={size} />
    case '~/Documents':
      return <FileText size={size} />
    case '~/Downloads':
      return <Download size={size} />
    case '~/Pictures':
      return <Image size={size} />
    default:
      return path.startsWith('~/Projects/') ? <FolderGit2 size={size} /> : <Folder size={size} />
  }
}

export function Places(props: NavigationProps) {
  return (
    <nav class='wf-places' aria-label='Places'>
      <small>Places</small>
      <For each={props.state.places}>
        {(path) => (
          <button
            title={path}
            aria-current={props.state.path === path ? 'true' : 'false'}
            onClick={() => void props.model.open(path)}
          >
            {placeIcon(path)}
            <bdi>{path === HOME_PATH ? 'Home' : path.split('/').at(-1)}</bdi>
          </button>
        )}
      </For>
    </nav>
  )
}

function Trail(props: NavigationProps) {
  const folder = createMemo(() => props.state.path)
  const paths = createMemo(() =>
    folder()
      .split('/')
      .map((_, i, all) => all.slice(0, i + 1).join('/')),
  )
  return (
    <nav class='wf-trail' aria-label='Current folder'>
      <For each={paths()}>
        {(path) => (
          <>
            <Show when={path !== HOME_PATH}>
              <ChevronRight size={12} />
            </Show>
            <button
              title={path}
              aria-label={'Go to ' + path}
              onClick={() => void props.model.open(path)}
            >
              {path === HOME_PATH ? <House size={15} /> : <bdi>{path.split('/').at(-1)}</bdi>}
            </button>
          </>
        )}
      </For>
    </nav>
  )
}

function Filter(props: NavigationProps) {
  let input!: HTMLInputElement
  const filter = createMemo(() => props.state.filter)
  onSettled(() => {
    input.focus()
  })
  return (
    <input
      type='search'
      aria-label='Filter this folder'
      placeholder='Filter this folder'
      ref={(element) => {
        input = element
      }}
      value={filter()}
      onInput={(event) => props.model.setFilter(event.currentTarget.value)}
    />
  )
}

interface ToolbarProps extends NavigationProps {
  searching: boolean
  toggle(): void
  searchRef(button: HTMLButtonElement): void
}

export function Toolbar(props: ToolbarProps) {
  const view = createMemo(() => props.state.view)
  function changeView(value: string | null) {
    if (value === View.List || value === View.Grid) props.model.setView(value)
  }
  function sort(value: string) {
    const option = Object.values(Sort).find((item) => item === value)
    if (option) props.model.setSort(option)
  }
  return (
    <div class='wf-tools'>
      <button
        aria-label='Back'
        title='Back'
        disabled={!props.state.canBack}
        onClick={() => void props.model.back()}
      >
        <ChevronLeft size={17} />
      </button>
      <button
        aria-label='Forward'
        title='Forward'
        disabled={!props.state.canForward}
        onClick={() => void props.model.forward()}
      >
        <ChevronRight size={17} />
      </button>
      <button
        aria-label='Refresh'
        title='Refresh'
        disabled={props.state.saving}
        onClick={() => props.model.reload()}
      >
        <RefreshCw size={16} />
      </button>
      <Show when={props.searching} fallback={<Trail model={props.model} state={props.state} />}>
        <Filter model={props.model} state={props.state} />
      </Show>
      <Show
        when={!props.state.preview}
        fallback={
          <button
            aria-label='Close preview'
            title='Close preview'
            onClick={() => void props.model.closePreview()}
          >
            <X size={17} />
          </button>
        }
      >
        <button
          ref={props.searchRef}
          aria-label='Search folder'
          title='Search folder'
          aria-pressed={props.searching ? 'true' : 'false'}
          onClick={() => props.toggle()}
        >
          {props.searching ? <X size={17} /> : <Search size={16} />}
        </button>
        <label class='wf-sort' title={'Sort by ' + props.state.sort}>
          <ArrowDownWideNarrow size={17} />
          <select
            aria-label='Sort by'
            value={props.state.sort}
            onChange={(event) => sort(event.currentTarget.value)}
          >
            <For each={Object.values(Sort)}>{(sort) => <option value={sort}>{sort}</option>}</For>
          </select>
        </label>
        <ToggleGroup aria-label='View' class='wf-views' value={view()} onChange={changeView}>
          <ToggleGroup.Item value={View.Grid} aria-label='Grid view' title='Grid view'>
            <LayoutGrid size={16} />
          </ToggleGroup.Item>
          <ToggleGroup.Item value={View.List} aria-label='List view' title='List view'>
            <List size={17} />
          </ToggleGroup.Item>
        </ToggleGroup>
      </Show>
    </div>
  )
}
