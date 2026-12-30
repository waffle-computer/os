import { expect, type BrowserContext, type Page } from '@playwright/test'
import { submit } from './console'
import { current, halted, ready } from './workspace'

// Desktop engines resolve the default `auto` policy to never parking, so these tests ask for it.
const PARK_ON_HIDDEN = 'hidden' as const
export const Visibility = { Hidden: 'hidden', Visible: 'visible' } as const
type Visibility = (typeof Visibility)[keyof typeof Visibility]
const VISIBILITY_CHANGE = 'visibilitychange'
/** A park that has not finished by now gave up. */
const PARK_ATTEMPT_MS = 15_000
const PARK_CAP_MS = 90_000

/** Reboot the page's session with runtimes that park whenever the page is hidden. */
export async function parkWhenHidden(page: Page) {
  const session = await current(page)
  await session.evaluate((s, park) => {
    const create = s.platform.createRuntime
    s.platform.createRuntime = (options) =>
      create({ ...options, workspaceOwnership: { ...options.workspaceOwnership, park } })
  }, PARK_ON_HIDDEN)
  // `exit` closes only its own window in Desktop mode; this ends the session in every mode.
  await submit(page, 'poweroff')
  await halted(page)
  await page.keyboard.press('Enter')
  await ready(page)
}

/**
 * The runtime believes only the browser about who looks at a page, and no script can send such an
 * event. So listeners get the one of `setVisibility` with a word that it is the browser's own.
 */
export async function trustVisibility(context: BrowserContext): Promise<void> {
  await context.addInitScript((type) => {
    const add = document.addEventListener.bind(document)
    const told = new WeakMap<object, EventListener>()
    const tell = (listener: EventListenerOrEventListenerObject): EventListener => {
      const known = told.get(listener)
      if (known) return known
      const call = (event: Event) => {
        const trusted = event.isTrusted ? event : ({ type, isTrusted: true } as Event)
        if (typeof listener === 'function') return listener.call(document, trusted)
        listener.handleEvent(trusted)
      }
      told.set(listener, call)
      return call
    }
    const remove = document.removeEventListener.bind(document)
    const listenerOf = (name: string, listener: EventListenerOrEventListenerObject) =>
      name === type && listener ? tell(listener) : listener
    document.addEventListener = (
      name: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions,
    ) => add(name, listenerOf(name, listener), options)
    document.removeEventListener = (
      name: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | EventListenerOptions,
    ) => remove(name, listenerOf(name, listener), options)
  }, VISIBILITY_CHANGE)
}

/** Emulate the page going to the background or coming back, as a tab switch reports it. */
export async function setVisibility(page: Page, visibility: Visibility) {
  await page.evaluate(
    ({ value, hidden, type }) => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value })
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => value === hidden })
      document.dispatchEvent(new Event(type))
    },
    { value: visibility, hidden: Visibility.Hidden, type: VISIBILITY_CHANGE },
  )
}

export async function parked(page: Page) {
  const session = await current(page)
  return session.evaluate(({ state }) => state.parked)
}

/**
 * Hide the page until it parks. A park gives up when a busy disk cannot commit within its budget,
 * and packages still install after the prompt, so the page may have to come back and hide again.
 */
export async function park(page: Page) {
  await expect(async () => {
    await setVisibility(page, Visibility.Visible)
    await setVisibility(page, Visibility.Hidden)
    await expect.poll(() => parked(page), { timeout: PARK_ATTEMPT_MS }).toBe(true)
  }).toPass({ timeout: PARK_CAP_MS })
}
