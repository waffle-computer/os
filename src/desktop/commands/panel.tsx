import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  onSettled,
  Show,
} from 'solid-js'
import Search from '@lucide/solid/icons/search'
import X from '@lucide/solid/icons/x'
import type { HostedKeys } from '../../wm'
import { WaffleMark } from '../mark'
import { commandIcon } from './icons'
import { CommandGroup, commandHint, commandSearch, type Command } from './list'
import { bindNavigation, retainChoice, type Choice } from './navigation'
import './panel.css'

export interface CommandPanelProps {
  readonly items: readonly Command[]
  readonly keys: Pick<HostedKeys, 'scope' | 'label'>
  readonly shortcut?: string | null
  ref?(panel: HTMLElement): void
  onDismiss(): void
  /** Return a validated path to select in the still-open search field. */
  onPick(item: Command): string | void
}

const OUTSIDE_TAB_ORDER = -1

function programVerb(item: Command | undefined) {
  if (item?.group !== CommandGroup.Programs) return
  return item.selectPath ? 'Show' : 'Copy'
}

/** Mount once per opening inside the shell's launcher layer. */
export function CommandPanel(props: CommandPanelProps) {
  let panel!: HTMLElement
  let input!: HTMLInputElement
  let list!: HTMLDivElement
  const listId = createUniqueId()
  const optionId = (index: number) => `${listId}-command-${index}`
  const [query, setQuery] = createSignal('')
  const search = createMemo(() => commandSearch(props.items))
  const items = createMemo(() => search()(query()))
  const [selected, setSelected] = createSignal<Choice | undefined>((previous) =>
    retainChoice(previous, query(), items()),
  )
  const active = createMemo(() => selected()?.index ?? 0)
  createEffect(
    query,
    () => {
      list.scrollTop = 0
    },
    { defer: true },
  )

  function highlight(index: number) {
    const item = items()[index]
    if (item && selected()?.item !== item) setSelected({ query: query(), item, index })
  }

  function select(index: number) {
    highlight(index)
    list.children.item(index)?.scrollIntoView({ block: 'nearest' })
  }

  function pick(item: Command) {
    const path = props.onPick(item)
    if (!path) return
    input.value = path
    setQuery(path)
    input.focus({ preventScroll: true })
    input.select()
  }

  onSettled(() => {
    props.ref?.(panel)
    const dispose = bindNavigation(props.keys, input, {
      items,
      active,
      select,
      pick,
    })
    input.focus({ preventScroll: true })
    return dispose
  })

  return (
    <section
      class='waffle-command-panel'
      ref={(el) => {
        panel = el
      }}
      role='dialog'
      aria-label='Commands'
      aria-modal='true'
    >
      <div class='command-query'>
        <Search size={21} aria-hidden='true' />
        <input
          ref={(el) => {
            input = el
          }}
          type='text'
          role='combobox'
          aria-label='Search commands'
          aria-autocomplete='list'
          aria-expanded='true'
          aria-controls={listId}
          aria-activedescendant={items()[active()] ? optionId(active()) : undefined}
          placeholder='Search apps, files and commands'
          autocomplete='off'
          autocapitalize='off'
          spellcheck='false'
          enterkeyhint='go'
          onInput={(event) => setQuery(event.currentTarget.value)}
        />
        <button type='button' aria-label='Dismiss' onClick={() => props.onDismiss()}>
          <kbd>Esc</kbd>
          <X size={19} aria-hidden='true' />
        </button>
      </div>
      <div
        class='command-results'
        role='listbox'
        aria-label='Results'
        id={listId}
        ref={(el) => {
          list = el
        }}
      >
        <For
          each={items()}
          fallback={
            <div class='command-empty' role='status'>
              <Search size={22} aria-hidden='true' />
              No matches
            </div>
          }
        >
          {(item, index) => {
            const Icon = commandIcon(item)
            const verb = programVerb(item)
            const action = verb && verb + ' executable path'
            const size = !item.command && item.group === CommandGroup.Apps ? 25 : 18
            const hint = () => (item.command ? props.keys.label(item.command) : commandHint(item))
            return (
              <div role='presentation'>
                <Show when={!query().trim() && items()[index() - 1]?.group !== item.group}>
                  <small aria-hidden='true'>{item.group}</small>
                </Show>
                <button
                  type='button'
                  id={optionId(index())}
                  role='option'
                  aria-label={action ? action + ' for ' + item.title : item.title}
                  aria-description={hint() ?? item.group}
                  aria-selected={active() === index() ? 'true' : 'false'}
                  tabindex={OUTSIDE_TAB_ORDER}
                  onMouseDown={(event) => event.preventDefault()}
                  onPointerMove={(event) => {
                    if (event.pointerType === 'mouse') highlight(index())
                  }}
                  onClick={() => pick(item)}
                >
                  <span class='command-art' aria-hidden='true' data-icon={item.icon}>
                    {item.image ? (
                      <img src={item.image} loading='lazy' alt='' />
                    ) : (
                      <Icon size={size} />
                    )}
                  </span>
                  <span class='command-name' dir='auto'>
                    {action ? item.title + ' · ' + hint() : item.title}
                  </span>
                  <span class='command-hint' dir='auto'>
                    {action ?? hint() ?? (query().trim() && item.group)}
                  </span>
                </button>
              </div>
            )
          }}
        </For>
      </div>
      <div class='command-footer' aria-hidden='true'>
        <WaffleMark size={18} />
        Waffle OS
        <Show when={props.shortcut}>
          <kbd>{props.shortcut}</kbd>
        </Show>
        <span>Navigate</span>
        <kbd>↑</kbd>
        <kbd>↓</kbd>
        <span>{programVerb(items()[active()]) ?? 'Open'}</span>
        <kbd>↵</kbd>
      </div>
    </section>
  )
}
