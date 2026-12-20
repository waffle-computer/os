import '@fontsource-variable/jetbrains-mono'
import type { ShellModeValue } from '../wm'
import { setController } from './controller'
import { defaultParts } from './defaults'
import type { ShellHost, ShellOptions, ShellParts, ShellSlots } from './host'
import { createShellHost } from './page-host'
import { storedCardLook } from './shell/card-look'
import { resolveShellMode } from './shell/mode'

export {
  desktopSnapshot,
  exportClipboard,
  importClipboard,
  moveWaylandWindow,
  openNewTerminal,
  setLayoutMode,
  visibleLines,
} from './controller'

interface PageOptions
  extends
    Pick<ShellOptions, 'titleBarHeightPx' | 'onPresentationError' | 'terminalAppearance'>,
    Partial<ShellParts> {
  readonly present?: (
    host: ShellHost,
    slots: ShellSlots,
    parts: ShellParts,
    signal: AbortSignal,
  ) => void
}

/** Only the bundled page owns these selectors, mode preference, title and browser driver. */
export async function desktop(
  mode: ShellModeValue = resolveShellMode(location.search, () => localStorage),
  {
    titleBarHeightPx,
    terminalAppearance,
    onPresentationError,
    present,
    ...overrides
  }: PageOptions = {},
): Promise<void> {
  const roots = {
    main: document.querySelector<HTMLElement>('main')!,
    stage: document.querySelector<HTMLElement>('#desktop-stage')!,
    console: document.querySelector<HTMLElement>('#console')!,
    terminal: document.querySelector<HTMLElement>('#terminal')!,
  }
  const slots = {
    touchKeys: document.querySelector<HTMLElement>('#keys')!,
    status: document.querySelector<HTMLElement>('[role="status"]')!,
  }
  const look = storedCardLook(() => localStorage)
  const host = createShellHost({
    roots,
    mode,
    titleBarHeightPx,
    terminalAppearance,
    pageKeys: true,
    onPresentationError,
    cardLook: look.read(),
    onCardLookChange: (value) => look.remember(value),
  })
  const previous = document.title
  try {
    host.subscribeTitle((suffix) => {
      document.title = suffix ? `Waffle OS · ${suffix}` : 'Waffle OS'
    })
    host.signal.addEventListener(
      'abort',
      () => {
        setController(undefined)
        document.title = previous
      },
      { once: true },
    )
    const parts = { ...defaultParts, ...overrides }
    if (present) present(host, slots, parts, host.signal)
    else host.attach(slots, parts)
    await host.start()
    if (!host.signal.aborted) setController(host.controller())
  } catch (error) {
    await host.shutdown()
    throw error
  }
}
