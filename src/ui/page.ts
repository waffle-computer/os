import '@fontsource-variable/jetbrains-mono'
import '../style.css'
import { BOOT_MENU_VALUE, BOOT_QUERY_PARAM } from '../bootloader/contract'
import { reloadPage } from '../session/reload'
import { describe } from '../session/state'
import { setController } from './controller'
import type { ShellHost, ShellOptions, ShellParts, ShellSlots, ShellTarget } from './host'
import { createShellHost } from './page-host'
import { offerPresentationRetry } from './recovery'

export { visibleLines } from './controller'

export type PageOptions<P extends ShellParts> = Pick<
  ShellOptions<P>,
  'onPresentationError' | 'terminalAppearance'
> &
  Partial<P> & {
    readonly present?: (
      host: ShellHost<P>,
      slots: ShellSlots,
      parts: P,
      signal: AbortSignal,
    ) => void
  }

async function navigateToBootMenu(host: Pick<ShellHost<ShellParts>, 'shutdown'>): Promise<void> {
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

/** Only the bundled page owns these selectors, title, navigation and browser driver. */
export async function startPage<P extends ShellParts>(
  target: ShellTarget<P>,
  options?: PageOptions<P>,
): Promise<void> {
  const { terminalAppearance, onPresentationError, present, ...overrides } = options ?? {}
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
  const parts = { ...target.defaults, ...overrides }
  const panic = document.querySelector<HTMLElement>('#panic')
  const recover = (error: unknown): void => {
    if (panic)
      offerPresentationRetry(
        panic,
        error,
        () => host.attach(slots, parts),
        host.signal,
        target.mode,
      )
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
      target,
      terminalAppearance,
      pageKeys: true,
      onPresentationError: onPresentationError ?? (panic ? recover : undefined),
      onBootMenu: openBootMenu,
    },
    { conceal: Boolean(present) },
  )
  const previous = document.title
  try {
    host.subscribeTitle((suffix) => {
      document.title = suffix ? `Waffle OS · ${suffix}` : 'Waffle OS'
    })
    host.signal.addEventListener(
      'abort',
      () => {
        document.title = previous
      },
      { once: true },
    )
    if (present) present(host, slots, parts, host.signal)
    else host.attach(slots, parts)
    await host.start()
    if (!host.signal.aborted) setController(host, host.signal)
  } catch (error) {
    const failed = host.takeFailedStart()
    await host.shutdown()
    throw failed ?? error
  }
}
