import type { BrowserContext } from '@playwright/test'

/**
 * What Option+Shift types on a Mac's US layout, by the code of each key that has a window
 * shortcut. Keys that type no character have their name.
 */
export const US_OPTION_SHIFT: Readonly<Record<string, string>> = {
  KeyH: 'Ó',
  KeyL: 'Ò',
  KeyQ: 'Œ',
  KeyM: 'Â',
  KeyF: 'Ï',
  KeyO: 'Ø',
  Enter: 'Enter',
  Space: '\u00a0',
  ArrowLeft: 'ArrowLeft',
  ArrowRight: 'ArrowRight',
  ArrowUp: 'ArrowUp',
  ArrowDown: 'ArrowDown',
  Minus: '—',
  Equal: '±',
  BracketLeft: '”',
  BracketRight: '’',
}

/**
 * Has Option+Shift type a Mac's characters on every page that says it is on a Mac, which one in
 * Playwright's WebKit always does. Playwright presses a PC's keys there too: Option+Shift+L comes
 * as `L`, which no Mac sends and which the page types in place of running a window shortcut.
 */
export async function typeLikeAMac(context: BrowserContext): Promise<void> {
  await context.addInitScript((typed) => {
    const { get } = Object.getOwnPropertyDescriptor(KeyboardEvent.prototype, 'key')!
    Object.defineProperty(KeyboardEvent.prototype, 'key', {
      configurable: true,
      get(this: KeyboardEvent): string {
        const key = get!.call(this) as string
        const mac = /mac/i.test(navigator.platform + navigator.userAgent)
        // An event that a test made itself has the key it was given.
        if (!mac || !this.isTrusted || !this.altKey || !this.shiftKey) return key
        return typed[this.code] ?? key
      },
    })
  }, US_OPTION_SHIFT)
}
