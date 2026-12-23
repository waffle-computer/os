import { BOOT_ABORT, MAIN_STARTED, PageLoad } from '../scripts/update-contract'
import {
  BOOT_MENU_VALUE,
  BOOT_QUERY_PARAM,
  BootDataset,
  BootKey,
  BootState,
  BootTrigger,
  cleanBootUrl,
  POST_REVEAL_MS,
  type BootMenuHandle,
  type BootSessionContext,
  type BootTriggerValue,
} from './bootloader/contract'
import { askForFirstFiles, cancelEarlyDownloads } from './early/downloads'
import { FailedLoad } from './session/load'
import { reloadPage } from './session/reload'
import { describe } from './session/state'
import { loadSession } from './ui/session-start'
import { requiredLoad } from './update/load'
import { offerReload } from './update/panic'
import type { ShellModeValue } from './wm/core'

type BootloaderModule = typeof import('./bootloader/bootloader')
type DesktopModule = typeof import('./ui/desktop')

const BOOT_TRIGGER_SELECTOR = '[data-boot-trigger]'

function hideBootloader(bootloader: HTMLElement | null): void {
  if (!bootloader) return
  bootloader.hidden = true
  bootloader.replaceChildren()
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

function replaceBootUrl(mode: ShellModeValue, saved: boolean, shellParam: string): void {
  const next = cleanBootUrl(location.href, mode, saved, shellParam)
  try {
    globalThis.history?.replaceState?.(null, '', next.href)
  } catch {
    // Sandboxed or synthetic environments may omit or block history rewrites.
  }
}

function schedulePostReveal(bootloader: HTMLElement | null, signal: AbortSignal): void {
  if (!bootloader || bootloader.hidden || bootloader.dataset[BootDataset.Visible] === '1') return
  const elapsed = globalThis.performance?.now?.() ?? 0
  const remaining = Math.max(0, Math.min(POST_REVEAL_MS, POST_REVEAL_MS - elapsed))
  const timer = setTimeout(() => {
    bootloader.dataset[BootDataset.Visible] = '1'
  }, remaining)
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
}

function raceDesktopOrInterrupt(
  desktopLoad: Promise<DesktopModule>,
  signal: AbortSignal,
): Promise<DesktopModule | null> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      void desktopLoad.catch(() => {})
      resolve(null)
    }
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    desktopLoad.then(
      (ui) => {
        signal.removeEventListener('abort', onAbort)
        resolve(ui)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        if (!signal.aborted) reject(error)
      },
    )
  })
}

function abortToReload(
  bootloader: HTMLElement | null,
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
  bootloader: HTMLElement | null,
  panic: HTMLElement | null,
  error: unknown,
  load?: FailedLoad,
): void {
  cancelEarlyDownloads()
  hideBootloader(bootloader)
  if (!panic) return
  const message = `Kernel panic: could not open tty1\n${describe(error)}\n\nPress Enter to retry.`
  const controller = new AbortController()
  const { signal } = controller
  const retry = () => {
    controller.abort()
    hidePanic(panic)
    void autoBoot(bootloader, panic)
  }
  // A retry or the boot menu takes the panic down, and the check of its file goes with it.
  signal.addEventListener('abort', () => load?.stop(), { once: true })
  void load?.late.then((updated) => {
    if (!updated || signal.aborted) return
    controller.abort()
    abortToReload(bootloader, panic, describe(error))
  })
  panic.hidden = false
  if (!bootloader) {
    panic.textContent = message
    bindPanicKeys(panic, retry, undefined, signal)
    return
  }
  const menuButton = document.createElement('button')
  menuButton.type = 'button'
  menuButton.className = 'wos-btn'
  menuButton.textContent = '[F2] Boot menu'
  const openBootMenu = () => {
    controller.abort()
    void openMenu(bootloader, panic, BootTrigger.Panic)
  }
  menuButton.addEventListener('click', openBootMenu, { signal })
  panic.replaceChildren(`${message}\n\n`, menuButton)
  bindPanicKeys(panic, retry, openBootMenu, signal)
}

async function handleStartupFailure(
  bootloader: HTMLElement | null,
  panic: HTMLElement | null,
  cause: unknown,
): Promise<void> {
  if (!(cause instanceof FailedLoad)) {
    showPanic(bootloader, panic, cause)
    return
  }
  if (await cause.verified) {
    abortToReload(bootloader, panic, describe(cause.error))
    return
  }
  showPanic(bootloader, panic, cause.error, cause)
}

function prepareMenuLoadingFrame(bootloader: HTMLElement): void {
  bootloader.hidden = false
  bootloader.dataset[BootDataset.State] = BootState.Menu
  bootloader.dataset[BootDataset.Visible] = '1'
  const trigger = bootloader.querySelector<HTMLButtonElement>(BOOT_TRIGGER_SELECTOR)
  if (trigger) trigger.disabled = true
  const note = bootloader.querySelector('.boot-note')
  if (note) {
    note.textContent = 'Loading firmware menu...'
    return
  }
  if (bootloader.childElementCount > 0) return
  const message = document.createElement('p')
  message.className = 'boot-note'
  message.textContent = 'Loading firmware menu...'
  bootloader.append(message)
}

async function bootSelectedTarget(
  mode: ShellModeValue,
  context: BootSessionContext,
  mod: BootloaderModule,
  bootloader: HTMLElement,
  panic: HTMLElement | null,
  getHandle: () => BootMenuHandle | undefined,
): Promise<void> {
  if (context.sessionTouched) {
    await mod.navigatePostResetBoot({
      mode,
      session: context.session,
      rememberMode: (selected) => mod.rememberShellMode(selected, () => localStorage),
      shellParam: mod.SHELL_QUERY_PARAM,
      href: location.href,
      assign: (url) => location.assign(url),
      reload: () => location.reload(),
      navigate: (action) => reloadPage(action),
    })
    return
  }
  const saved = mod.rememberShellMode(mode, () => localStorage)
  replaceBootUrl(mode, saved, mod.SHELL_QUERY_PARAM)
  let ui: DesktopModule
  try {
    ui = await requiredLoad(PageLoad.Desktop, () => import('./ui/desktop'))
  } catch (cause) {
    if (!(cause instanceof FailedLoad)) throw cause
    if (await cause.verified) {
      getHandle()?.dispose()
      abortToReload(bootloader, panic, describe(cause.error))
      return
    }
    cause.stop()
    throw cause.error
  }
  getHandle()?.dispose()
  hideBootloader(bootloader)
  try {
    await ui.desktop(mode)
  } catch (cause) {
    await handleStartupFailure(bootloader, panic, cause)
  }
}

async function openMenu(
  bootloader: HTMLElement,
  panic: HTMLElement | null,
  trigger: BootTriggerValue,
): Promise<void> {
  cancelEarlyDownloads()
  hidePanic(panic)
  prepareMenuLoadingFrame(bootloader)
  let mod: BootloaderModule
  try {
    mod = await requiredLoad(PageLoad.Bootloader, () => import('./bootloader/bootloader'))
  } catch (cause) {
    await handleStartupFailure(bootloader, panic, cause)
    return
  }
  const defaultMode = mod.peekShellMode(location.search, () => localStorage)
  const handle: BootMenuHandle = mod.mountBootloader({
    root: bootloader,
    defaultMode,
    trigger,
    loadSession,
    onBoot: (mode, context) =>
      bootSelectedTarget(mode, context, mod, bootloader, panic, () => handle),
    onStaleLoad: (detail) => {
      handle.dispose()
      abortToReload(bootloader, panic, detail)
    },
  })
}

function bindPhaseAInterrupt(
  bootloader: HTMLElement | null,
  onInterrupt: () => void,
  signal: AbortSignal,
): void {
  if (!bootloader) return
  document.addEventListener(
    'keydown',
    (event) => {
      if (!isPlainInterruptKey(event)) return
      event.preventDefault()
      onInterrupt()
    },
    { signal },
  )
  bootloader.addEventListener(
    'click',
    (event) => {
      if (!isTriggerClick(event.target)) return
      event.preventDefault()
      onInterrupt()
    },
    { signal },
  )
}

async function autoBoot(bootloader: HTMLElement | null, panic: HTMLElement | null): Promise<void> {
  const phaseA = new AbortController()
  const loadAbort = new AbortController()
  let interrupted = false
  schedulePostReveal(bootloader, phaseA.signal)
  bindPhaseAInterrupt(
    bootloader,
    () => {
      interrupted = true
      loadAbort.abort()
      phaseA.abort()
    },
    phaseA.signal,
  )
  try {
    const desktopLoad = requiredLoad(
      PageLoad.Desktop,
      () => import('./ui/desktop'),
      loadAbort.signal,
    )
    const ui = await raceDesktopOrInterrupt(desktopLoad, phaseA.signal)
    phaseA.abort()
    if (interrupted || !ui) {
      if (bootloader) await openMenu(bootloader, panic, BootTrigger.Interrupt)
      return
    }
    hideBootloader(bootloader)
    await ui.desktop()
  } catch (cause) {
    phaseA.abort()
    await handleStartupFailure(bootloader, panic, cause)
  }
}

function start(): void {
  const bootloader = document.querySelector<HTMLElement>('#bootloader')
  const panic = document.querySelector<HTMLElement>('#panic')
  const queryMenu = new URLSearchParams(location.search).get(BOOT_QUERY_PARAM) === BOOT_MENU_VALUE
  const latched = bootloader?.dataset[BootDataset.Interrupt] === '1'
  if (bootloader && (queryMenu || latched)) {
    delete bootloader.dataset[BootDataset.Interrupt]
    void openMenu(bootloader, panic, queryMenu ? BootTrigger.Query : BootTrigger.Interrupt)
    return
  }
  void autoBoot(bootloader, panic)
  // The import of the desktop has asked for its files by now, so those come first.
  askForFirstFiles()
}

window.dispatchEvent(new Event(MAIN_STARTED))
start()
