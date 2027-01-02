import type { TerminalAppearance } from '../../terminal/appearance'
import type { Wallpaper } from '../themes'
import { terminalAppearance } from '../themes/colors'
import type { Preferences } from './state'

export type ApplyTerminal = (appearance: TerminalAppearance) => void

export function bindAppearance(root: HTMLElement, terminal?: ApplyTerminal) {
  const { style } = root
  const previous = new Map<string, [string, string]>()
  const attributes = new Map<string, string | undefined>()
  let last: Preferences | undefined
  let displayed: Wallpaper | undefined

  function write(key: string, value: string) {
    if (!previous.has(key))
      previous.set(key, [style.getPropertyValue(key), style.getPropertyPriority(key)])
    style.setProperty(key, value)
  }

  function attribute(key: string, value: string) {
    if (!attributes.has(key)) attributes.set(key, root.dataset[key])
    root.dataset[key] = value
  }

  function apply(prefs: Preferences, wall: Wallpaper | undefined) {
    const { theme, font, opacity, blur, motion } = prefs
    if (theme !== last?.theme) {
      for (const [name, value] of Object.entries(theme.colors)) write('--' + name, value)
      write('color-scheme', theme.mode)
      attribute('mode', theme.mode)
      attribute('theme', theme.key)
    }
    if (!last || wall !== displayed) {
      write('--wall', wall ? `url("${wall.url}")` : 'var(--background)')
      displayed = wall
    }
    if (opacity !== last?.opacity) write('--opacity', opacity + '%')
    if (blur !== last?.blur) write('--blur', blur + 'px')
    if (motion !== last?.motion) attribute('motion', String(motion))
    if (font !== last?.font) write('--font', font + 'px')
    const changed = theme !== last?.theme || font !== last?.font
    last = prefs
    if (changed) terminal?.(terminalAppearance(theme.colors, font))
  }

  function dispose() {
    for (const [key, [value, priority]] of previous) style.setProperty(key, value, priority)
    for (const [key, value] of attributes) {
      if (value === undefined) delete root.dataset[key]
      else root.dataset[key] = value
    }
  }

  return { apply, dispose }
}
