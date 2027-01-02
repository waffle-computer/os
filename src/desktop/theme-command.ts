import {
  Kind,
  invalid,
  refused,
  type Dispatch,
  type Handler,
  type Result,
  type ThemeInput,
} from '../commands/contract'
import type { Command } from '../commands/declaration'
import { themes, type Settings, type Theme } from './preferences'

export const SetTheme: Command<ThemeInput> = {
  id: 'set theme',
  aliases: ['theme'],
  title: 'Change theme',
  kind: Kind.Change,
  usage: 'THEME',
  details: () =>
    'Use waffle theme nord. Choose from ' + themes.map((theme) => theme.key).join(', ') + '.',
  async parse(words) {
    const { isName } = await import('../session/desktop-options')
    if (words.length !== 1 || !isName(words[0]))
      return { ok: false, error: 'Choose one theme.', usage: true }
    return { ok: true, input: { theme: words[0] } }
  },
}

export function themeCommand(settings: Settings): Handler<ThemeInput> {
  return async ({ theme }, context) => {
    const choice = themes.find((item) => item.key === theme)
    if (!choice)
      return invalid('Unknown theme. Choose ' + themes.map((item) => item.key).join(', ') + '.')
    let result: Result | undefined
    function applied(before: string, after: string) {
      result = { ok: true, before, after, changed: before !== after }
    }
    try {
      await settings.chooseTheme(choice, {
        signal: context.signal,
        current: () => context.current(),
        applied,
      })
    } catch (error) {
      return refused(error instanceof Error ? error.message : 'Could not apply this theme.')
    }
    return result ?? refused('Theme change cancelled.')
  }
}

export async function chooseTheme(dispatch: Dispatch, theme: Theme): Promise<void> {
  const result = await dispatch(SetTheme, { theme: theme.key })
  if (!result.ok) throw new Error(result.error)
}
