import type { BrowserContext } from '@playwright/test'

export const VISIBILITY_CHANGE = 'visibilitychange'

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
