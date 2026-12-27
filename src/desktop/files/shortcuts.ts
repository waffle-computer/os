import {
  createKeyContext,
  parseKeyContext,
  type CommandEvent,
  type KeymapEntry,
} from '@shaulavo/hotkeys'

const ItemCommand = { Rename: 'files.rename', Delete: 'files.delete' } as const
const ITEM = 'FileItem'
const itemContext = parseKeyContext(ITEM)
const emptyContext = createKeyContext()
const bindings: readonly KeymapEntry[] = [
  { keys: 'F2', command: ItemCommand.Rename, context: ITEM },
  { keys: 'Delete', command: ItemCommand.Delete, context: ITEM },
]

interface ItemActions {
  rename(): boolean
  remove(): boolean
}

/** Share the desktop's focus node so its other commands still work on a file button. */
export function fileShortcuts(doc: Document) {
  const items = new WeakMap<Element, ItemActions>()

  function attach(button: HTMLButtonElement, actions: ItemActions) {
    items.set(button, actions)
    return () => {
      items.delete(button)
    }
  }

  function readContext() {
    const active = doc.activeElement
    return active && items.has(active) ? itemContext : emptyContext
  }

  function target({ source, input }: CommandEvent<KeyboardEvent>) {
    const active = doc.activeElement
    if (!active || source?.target !== active || input?.repeat) return
    return items.get(active)
  }

  const commands = {
    [ItemCommand.Rename]: (event: CommandEvent<KeyboardEvent>) => target(event)?.rename() ?? false,
    [ItemCommand.Delete]: (event: CommandEvent<KeyboardEvent>) => target(event)?.remove() ?? false,
  }
  return { bindings, commands, readContext, attach }
}

export type BindFileItem = ReturnType<typeof fileShortcuts>['attach']
