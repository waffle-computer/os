import { BOOT_ABORT, MAIN_STARTED, PageLoad } from '../scripts/update-contract'
import {
  BOOT_MENU_VALUE,
  BOOT_QUERY_PARAM,
  BootDataset,
  BootKey,
  BootState,
  bootFailure,
  cleanBootUrl,
  type BootMenuHandle,
  type BootSessionContext,
} from './bootloader/contract'
import { askForFirstFiles, cancelEarlyDownloads, selectFirstFiles } from './early/downloads'
import { reloadPage } from './session/reload'
import { describe } from './session/state'
import { loadSession } from './ui/session-start'
import { peekShellMode, rememberShellMode, SHELL_QUERY_PARAM } from './ui/shell/mode'
import { requiredLoad, requiredTogether } from './update/load'
import { offerReload, RETRY } from './update/panic'
import { ShellMode, type ShellModeValue } from './shell-mode'

type BootloaderModule = typeof import('./bootloader/bootloader')
type StartTarget = () => Promise<void>

interface Bootloader {
  readonly root: HTMLElement
  /** Keep the document's POST frame while the selector or a panic takes its place. */
  readonly post: Element | null
}

interface AutomaticBoot {
  readonly mode: ShellModeValue
  readonly target: AbortController
  readonly firmware: AbortSignal
  prepared?: ReturnType<typeof loadPage>
}

const BOOT_TRIGGER_SELECTOR = '[data-boot-trigger]'
const StartupError = {
  Firmware: 'Could not load the boot menu',
  Target: 'Could not load the selected interface',
  Terminal: 'Kernel panic: could not open tty1',
} as const
type StartupError = (typeof StartupError)[keyof typeof StartupError]

function hideBootloader(bootloader: Bootloader | null): void {
  if (!bootloader) return
  bootloader.root.hidden = true
  bootloader.root.replaceChildren()
}

function hidePanic(panic: HTMLElement | null): void {
  if (!panic) return
  panic.hidden = true
  panic.replaceChildren()
  panic.removeAttribute('role')
}

function isPlainInterruptKey(event: KeyboardEvent): boolean {
  return (
    event.key === BootKey.Interrupt &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.metaKey &&
    !event.shiftKey &&
    !event.isComposing
  )
}

function isTriggerClick(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(BOOT_TRIGGER_SELECTOR) !== null
}

function isInsidePanicButton(panic: HTMLElement, target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  const button = target.closest('button')
  return button !== null && panic.contains(button)
}

function replaceBootUrl(mode: ShellModeValue, saved: boolean): void {
  const next = cleanBootUrl(location.href, mode, saved, SHELL_QUERY_PARAM)
  try {
    globalThis.history?.replaceState?.(null, '', next.href)
  } catch {
    // Sandboxed or synthetic environments may omit or block history rewrites.
  }
}

function loadPage() {
  const owner = new AbortController()
  const loaded = requiredLoad(PageLoad.Page, () => import('./ui/page'), owner.signal)
  return { owner, loaded }
}

/** POST can be interrupted up to this point. Only the selected target may request its files. */
async function loadTarget(mode: ShellModeValue, prepared = loadPage()): Promise<StartTarget> {
  const { owner, loaded } = prepared
  selectFirstFiles(mode)
  if (mode === ShellMode.Console) {
    const [page, ui] = await requiredTogether(owner, [
      loaded,
      requiredLoad(PageLoad.Console, () => import('./ui/console'), owner.signal),
    ])
    return () => page.startPage(ui.consoleTarget)
  }
  const [page, ui, desktop] = await requiredTogether(owner, [
    loaded,
    requiredLoad(PageLoad.Desktop, () => import('./ui/desktop'), owner.signal),
    requiredLoad(PageLoad.Presentation, () => import('./desktop/host'), owner.signal),
  ])
  const presentation = desktop.desktopPresentation
  return () => page.startPage(ui.desktopTarget(presentation))
}

async function startHost(
  start: StartTarget,
  bootloader: Bootloader | null,
  panic: HTMLElement | null,
): Promise<void> {
  hideBootloader(bootloader)
  try {
    await start()
  } catch (cause) {
    await handleStartupFailure(bootloader, panic, cause, StartupError.Terminal)
  }
}

function abortToReload(
  bootloader: Bootloader | null,
  panic: HTMLElement | null,
  detail: string,
): void {
  cancelEarlyDownloads()
  window.dispatchEvent(new Event(BOOT_ABORT))
  hideBootloader(bootloader)
  if (panic) offerReload(panic, detail)
}

function bindPanicKeys(
  panic: HTMLElement,
  onRetry: () => void,
  onMenu: (() => void) | undefined,
  signal: AbortSignal,
): void {
  document.addEventListener(
    'keydown',
    (event) => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return
      if (event.key === BootKey.Enter && !event.shiftKey) {
        if (isInsidePanicButton(panic, event.target)) return
        event.preventDefault()
        onRetry()
        return
      }
      if (onMenu && event.key === BootKey.Interrupt && !event.shiftKey) {
        event.preventDefault()
        onMenu()
      }
    },
    { signal },
  )
}

function showPanic(
  bootloader: Bootloader | null,
  panic: HTMLElement | null,
  title: StartupError,
  error: unknown,
  controller: AbortController,
): void {
  cancelEarlyDownloads()
  hideBootloader(bootloader)
  if (!panic) return controller.abort()
  const message = `${title}\n${describe(error)}\n\nPress Enter to retry.`
  const { signal } = controller
  const retry = () => {
    controller.abort()
    hidePanic(panic)
    if (bootloader && title === StartupError.Firmware) {
      void openMenu(bootloader, panic)
      return
    }
    void autoBoot(bootloader, panic)
  }
  panic.hidden = false
  panic.setAttribute('role', 'alert')
  const retryButton = document.createElement('button')
  retryButton.type = 'button'
  retryButton.className = 'wos-btn is-primary'
  retryButton.textContent = RETRY
  retryButton.addEventListener('click', retry, { signal })
  panic.replaceChildren(`${message}\n\n`, retryButton)
  if (!bootloader) {
    bindPanicKeys(panic, retry, undefined, signal)
    return
  }
  const menuButton = document.createElement('button')
  menuButton.type = 'button'
  menuButton.className = 'wos-btn'
  menuButton.textContent = '[F2] Boot menu'
  const openBootMenu = () => {
    controller.abort()
    void openMenu(bootloader, panic)
  }
  menuButton.addEventListener('click', openBootMenu, { signal })
  panic.append(' ', menuButton)
  bindPanicKeys(panic, retry, openBootMenu, signal)
}

function handleStartupFailure(
  bootloader: Bootloader | null,
  panic: HTMLElement | null,
  cause: unknown,
  title: StartupError,
): Promise<void> {
  const controller = new AbortController()
  const failure = bootFailure(controller.signal, (detail) => {
    controller.abort()
    abortToReload(bootloader, panic, detail)
  })
  return failure.report(cause, (error) => showPanic(bootloader, panic, title, error, controller))
}

function showFirmware(
  { root, post }: Bootloader,
  mode?: ShellModeValue,
  interruptible = false,
): void {
  if (post && post.parentElement !== root) root.replaceChildren(post)
  root.hidden = false
  root.dataset[BootDataset.State] = mode ? BootState.Post : BootState.Menu
  delete root.dataset[BootDataset.View]
  delete root.dataset[BootDataset.Busy]
  const trigger = root.querySelector<HTMLButtonElement>(BOOT_TRIGGER_SELECTOR)
  if (trigger) {
    trigger.disabled = !interruptible
    trigger.hidden = !interruptible && mode === ShellMode.Console
  }
  const note = root.querySelector<HTMLElement>('.boot-note')
  if (!note) return
  note.classList.toggle('sr-only', mode === ShellMode.Console)
  if (!mode) {
    note.textContent = 'Loading firmware menu...'
    return
  }
  const message = mode === ShellMode.Desktop ? 'Loading Desktop…' : 'Loading Console…'
  if (note.textContent !== message) note.textContent = message
}

async function bootSelectedTarget(
  mode: ShellModeValue,
  context: BootSessionContext,
  mod: BootloaderModule,
  bootloader: Bootloader,
  panic: HTMLElement | null,
  handle: BootMenuHandle,
  automatic?: AutomaticBoot,
): Promise<void> {
  // Vite remembers a failed script preload. Transfer its original observation once, even after F2.
  const prepared = automatic?.prepared
  if (automatic) delete automatic.prepared
  if (context.sessionTouched) {
    prepared?.owner.abort()
    await mod.navigatePostResetBoot({
      mode,
      session: context.session,
      rememberMode: (selected) => rememberShellMode(selected, () => localStorage),
      shellParam: SHELL_QUERY_PARAM,
      href: location.href,
      assign: (url) => location.assign(url),
      reload: () => location.reload(),
      navigate: (action) => reloadPage(action),
    })
    return
  }
  const saved = rememberShellMode(mode, () => localStorage)
  replaceBootUrl(mode, saved)
  askForFirstFiles()
  let start: StartTarget
  try {
    start = await loadTarget(mode, prepared)
  } catch (error) {
    cancelEarlyDownloads()
    throw error
  }
  handle.dispose()
  await startHost(start, bootloader, panic)
}

function interrupt(automatic: AutomaticBoot): void {
  automatic.target.abort()
  cancelEarlyDownloads()
}

/** The same selector handles an interrupted POST, explicit setup and recovery. */
async function openMenu(
  bootloader: Bootloader,
  panic: HTMLElement | null,
  automatic?: AutomaticBoot,
): Promise<void> {
  hidePanic(panic)
  showFirmware(bootloader, automatic?.mode, Boolean(automatic))
  const inline = new AbortController()
  if (automatic) {
    bindPhaseAInterrupt(
      bootloader.root,
      () => {
        inline.abort()
        interrupt(automatic)
        showFirmware(bootloader)
      },
      AbortSignal.any([inline.signal, automatic.firmware]),
    )
  } else {
    cancelEarlyDownloads()
  }
  try {
    const mod = await requiredLoad(
      PageLoad.Bootloader,
      () => import('./bootloader/bootloader'),
      automatic?.firmware,
    )
    if (automatic?.firmware.aborted) return
    mountSelector(mod, bootloader, panic, automatic)
  } catch (cause) {
    if (automatic?.firmware.aborted) return
    automatic?.prepared?.owner.abort()
    if (automatic) interrupt(automatic)
    await handleStartupFailure(bootloader, panic, cause, StartupError.Firmware)
  } finally {
    inline.abort()
  }
}

function mountSelector(
  mod: BootloaderModule,
  bootloader: Bootloader,
  panic: HTMLElement | null,
  automatic?: AutomaticBoot,
): void {
  const defaultMode = automatic?.mode ?? peekShellMode(location.search, () => localStorage)
  const handle: BootMenuHandle = mod.mountBootloader({
    root: bootloader.root,
    defaultMode,
    interrupt:
      automatic && !automatic.target.signal.aborted ? () => interrupt(automatic) : undefined,
    loadSession,
    onBoot: (mode, context) =>
      bootSelectedTarget(mode, context, mod, bootloader, panic, handle, automatic),
    onStaleLoad: (detail) => {
      automatic?.prepared?.owner.abort()
      handle.dispose()
      abortToReload(bootloader, panic, detail)
    },
  })
  automatic?.firmware.addEventListener('abort', handle.dispose, { once: true })
}

function bindPhaseAInterrupt(
  bootloader: HTMLElement,
  onInterrupt: () => void,
  signal: AbortSignal,
): void {
  document.addEventListener(
    'keydown',
    (event) => {
      if (!isPlainInterruptKey(event)) return
      event.preventDefault()
      onInterrupt()
    },
    { signal },
  )
  const press = (event: Event) => {
    if (!isTriggerClick(event.target)) return
    event.preventDefault()
    onInterrupt()
  }
  bootloader.addEventListener('pointerdown', press, { signal })
  bootloader.addEventListener('click', press, { signal })
}

async function autoBoot(bootloader: Bootloader | null, panic: HTMLElement | null): Promise<void> {
  const target = new AbortController()
  const firmware = new AbortController()
  const mode = peekShellMode(location.search, () => localStorage)
  // Start the required imports first so their preload checks own any shared stylesheets.
  const prepared = loadPage()
  if (bootloader)
    void openMenu(bootloader, panic, { mode, target, prepared, firmware: firmware.signal })
  askForFirstFiles()
  let start: StartTarget
  try {
    await prepared.loaded
    if (target.signal.aborted) return
    firmware.abort()
    // Keep a mounted Console selector frozen. Otherwise retire inline F2 in place.
    if (
      bootloader &&
      (mode === ShellMode.Desktop || bootloader.post?.parentElement === bootloader.root)
    )
      showFirmware(bootloader, mode)
    start = await loadTarget(mode, prepared)
  } catch (cause) {
    if (target.signal.aborted) return
    firmware.abort()
    await handleStartupFailure(bootloader, panic, cause, StartupError.Target)
    return
  }
  if (new URLSearchParams(location.search).get(SHELL_QUERY_PARAM) === mode)
    rememberShellMode(mode, () => localStorage)
  await startHost(start, bootloader, panic)
}

function start(): void {
  const root = document.querySelector<HTMLElement>('#bootloader')
  const bootloader = root && { root, post: root.querySelector('.boot-frame') }
  const panic = document.querySelector<HTMLElement>('#panic')
  const queryMenu = new URLSearchParams(location.search).get(BOOT_QUERY_PARAM) === BOOT_MENU_VALUE
  const latched = root?.dataset[BootDataset.Interrupt] === '1'
  if (bootloader && (queryMenu || latched)) {
    delete bootloader.root.dataset[BootDataset.Interrupt]
    void openMenu(bootloader, panic)
    return
  }
  void autoBoot(bootloader, panic)
}

window.dispatchEvent(new Event(MAIN_STARTED))
start()
