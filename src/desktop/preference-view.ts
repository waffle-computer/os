import { createStore } from 'solid-js'
import { onRelease } from './lifetime'
import type { Preferences, Settings } from './preferences'

/** The headless renderer updates its seed in place. Copy the frozen snapshot once and
 * keep the theme and wallpaper objects that Settings validates by identity. */
export function preferenceView(settings: Settings, signal: AbortSignal): Preferences {
  const [prefs, publish] = createStore({ ...settings.snapshot() }, { shallow: true })
  onRelease(
    signal,
    settings.follow((next) => publish(() => next)),
  )
  return prefs
}
