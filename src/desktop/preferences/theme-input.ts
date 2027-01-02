import type { ThemeInput } from '../../commands/contract'
import type { Arguments, Grammar } from '../../commands/declaration'
import { isName, invalidArguments } from '../../session/commands/desktop-options'
import { themes } from './index'

export const theme: Grammar<Arguments<ThemeInput>> = {
  usage: 'THEME',
  details: 'Use waffle theme nord. Choose from ' + themes.map((item) => item.key).join(', ') + '.',
  parse(words) {
    if (words.length !== 1 || !isName(words[0])) return invalidArguments('Choose one theme.')
    return { ok: true, input: { theme: words[0] } }
  },
}
