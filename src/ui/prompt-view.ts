import type { KeymapEntry } from '@shaulavo/hotkeys'
import type { StatusLine } from './status'
import type { HostedKeys } from '../wm'
import {
  BannerCommand,
  type BannerCommandValue,
  type ConfirmBar,
  type Prompt,
  type PromptView,
} from './confirm-bar'

export interface PromptSlot {
  readonly parent: HTMLElement
  readonly before?: HTMLElement | null
}

export interface PromptPart extends PromptView {
  /** A dedicated, non-interactive focus anchor around the presenter's own controls. */
  readonly root: HTMLElement
}

export type PromptBuilder = (slot: PromptSlot, signal: AbortSignal) => PromptPart

export interface PromptOptions extends PromptSlot {
  readonly keys: HostedKeys
  /** Opt in only when this shell owns keys at the otherwise unfocused document. */
  readonly pageKeys?: boolean
  readonly onHide?: () => void
}

export interface PromptContext extends PromptOptions {
  readonly bar: Pick<ConfirmBar, 'attach'>
  readonly status: Pick<StatusLine, 'get' | 'subscribe'>
  readonly statusElement: HTMLElement
}

export type PromptPresentation = (context: PromptContext, signal: AbortSignal) => void

const BANNER_CONTEXT = 'Banner'
const SCRIPT_FOCUS_TAB_INDEX = -1
const BANNER_KEYMAP: readonly KeymapEntry[] = [
  { keys: 'Enter', command: BannerCommand.Accept, context: BANNER_CONTEXT },
  { keys: 'Shift+Enter', command: BannerCommand.Accept, context: BANNER_CONTEXT },
  { keys: 'R', command: BannerCommand.Retry, context: BANNER_CONTEXT },
  { keys: 'Shift+R', command: BannerCommand.Retry, context: BANNER_CONTEXT },
]

/** The presenter owns markup. The binding owns recovery focus and the hosted key scope. */
export function mountPrompts(
  bar: Pick<ConfirmBar, 'attach'>,
  options: PromptOptions,
  build: PromptBuilder,
  signal?: AbortSignal,
): Pick<PromptView, 'dispose'> {
  return bar.attach((lifetime) => {
    // A builder's abort listener can mount a successor that needs these same page keys.
    const keys = new AbortController()
    lifetime.addEventListener('abort', () => keys.abort(), { once: true })
    const part = build({ parent: options.parent, before: options.before }, lifetime)
    try {
      return bind(part, options, keys.signal)
    } catch (error) {
      part.dispose()
      throw error
    }
  }, signal)
}

function isButton(element: Element | null): boolean {
  return element?.tagName === 'BUTTON'
}

function bind(part: PromptPart, options: PromptOptions, signal: AbortSignal): PromptView {
  const { root } = part
  const doc = root.ownerDocument
  if (!options.parent.contains(root) || root === options.parent)
    throw new Error('Missing prompt root')
  const page = [doc.body, doc.documentElement]
  let current: Prompt | null = null
  let release: (() => void)[] = []

  function run(command: BannerCommandValue, event: KeyboardEvent | null): boolean {
    if (!current?.takeFocus || !event || !root.isConnected || !current.isCurrent()) return false
    const target = event.target as HTMLElement
    const fallback = options.pageKeys && page.includes(target)
    if (!fallback && target !== root) {
      if (command === BannerCommand.Accept || target.tagName !== 'BUTTON' || !root.contains(target))
        return false
    }
    const action = current.actions.find((candidate) => candidate.commands?.includes(command))
    if (!action) return false
    if (fallback) root.focus()
    action.onClick()
    return true
  }

  /** Whoever was on a button stays on one, if the new prompt leaves no choice between several. */
  function anchor(prompt: Prompt, onButton: boolean): HTMLElement {
    if (!onButton || prompt.actions.length !== 1) return root
    return root.querySelector('button') ?? root
  }

  const scope = options.keys.scope(
    root,
    {
      bindings: BANNER_KEYMAP,
      context: BANNER_CONTEXT,
      commands: {
        [BannerCommand.Accept]: (event) => run(BannerCommand.Accept, event.source),
        [BannerCommand.Retry]: (event) => run(BannerCommand.Retry, event.source),
      },
    },
    signal,
  )

  return {
    update(prompt) {
      const previous = current
      const onButton = isButton(doc.activeElement) && root.contains(doc.activeElement)
      current = null
      for (const remove of release) remove()
      release = []
      part.update(prompt)
      if (signal.aborted || (prompt && !prompt.isCurrent())) return
      current = prompt
      if (previous && !prompt?.takeFocus && (!prompt || previous.id !== prompt.id))
        options.onHide?.()
      if (!prompt?.takeFocus || signal.aborted) return
      if (options.pageKeys) release = page.map((el) => scope.attach(el))
      root.tabIndex = SCRIPT_FOCUS_TAB_INDEX
      const focused = doc.activeElement
      if (!focused || page.includes(focused as HTMLElement) || options.parent.contains(focused))
        anchor(prompt, onButton).focus()
    },
    dispose() {
      scope.dispose()
      part.dispose()
    },
  }
}
