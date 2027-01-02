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
  choices: () =>
    themes.map((theme) => ({
      title: theme.name,
      image: theme.wallpapers[0].thumbnail,
      input: { theme: theme.key },
    })),
  grammar: async () => (await import('./theme-input')).theme,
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
