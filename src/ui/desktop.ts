import '@fontsource-variable/jetbrains-mono'
import { BOOT_MENU_VALUE, BOOT_QUERY_PARAM } from '../bootloader/contract'
import { reloadPage } from '../session/reload'
import { describe } from '../session/storage'
import type { ShellModeValue } from '../wm'
import { setController } from './controller'
import { defaultParts } from './defaults'
import type { ShellHost, ShellOptions, ShellParts, ShellSlots } from './host'
import { createShellHost } from './page-host'
import { offerPresentationRetry } from './recovery'
import { storedCardLook } from './shell/card-look'
import { resolveShellMode } from './shell/mode'
import type { DesktopPresentation } from './shell/ui'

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
  readonly presentation?: DesktopPresentation
  readonly present?: (
    host: ShellHost,
    slots: ShellSlots,
    parts: ShellParts,
    signal: AbortSignal,
  ) => void
}

async function navigateToBootMenu(host: ShellHost): Promise<void> {
  await host.shutdown()
  const next = new URL(location.href)
  next.searchParams.set(BOOT_QUERY_PARAM, BOOT_MENU_VALUE)
  await reloadPage(
    next.href === location.href ? () => location.reload() : () => location.assign(next.href),
  )
}

function reportBootMenuFailure(error: unknown): void {
  const panic = document.querySelector<HTMLElement>('#panic')
  if (!panic) return
  panic.hidden = false
  panic.textContent = `Could not open boot menu\n${describe(error)}`
}

/** Only the bundled page owns these selectors, mode preference, title and browser driver. */
export async function desktop(
  mode: ShellModeValue = resolveShellMode(location.search, () => localStorage),
  {
    titleBarHeightPx,
    terminalAppearance,
    onPresentationError,
    presentation,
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
  const parts = { ...defaultParts, ...overrides }
  const panic = document.querySelector<HTMLElement>('#panic')
  const recover = (error: unknown): void => {
    if (panic) offerPresentationRetry(panic, error, () => host.attach(slots, parts), host.signal)
  }
  let openingBootMenu = false
  const openBootMenu = () => {
    if (openingBootMenu) return
    openingBootMenu = true
    void navigateToBootMenu(host).catch((error: unknown) => {
      openingBootMenu = false
      reportBootMenuFailure(error)
    })
  }
  const host = createShellHost(
    {
      roots,
      mode,
      titleBarHeightPx,
      terminalAppearance,
      pageKeys: true,
      onPresentationError: onPresentationError ?? (presentation && panic ? recover : undefined),
      onBootMenu: openBootMenu,
      cardLook: look.read(),
      onCardLookChange: (value) => look.remember(value),
    },
    { conceal: Boolean(present), presentation },
  )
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
    if (present) present(host, slots, parts, host.signal)
    else host.attach(slots, parts)
    await host.start()
    if (!host.signal.aborted) setController(host.controller())
  } catch (error) {
    const failed = host.takeFailedStart()
    await host.shutdown()
    throw failed ?? error
  }
}
