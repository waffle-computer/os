import { DesktopProgram } from '../session/desktop-command'
import { Application, Kind, type OpenInput } from './contract'
import type { Command } from './declaration'

export const Open: Command<OpenInput> = {
  id: DesktopProgram.Open,
  aliases: [DesktopProgram.XdgOpen],
  aliasUsage: { [DesktopProgram.XdgOpen]: 'PATH' },
  title: 'Open app or file',
  kind: Kind.Effect,
  usage: '[-n] [-a APP] [PATH]',
  details: () =>
    'Run waffle list for available apps. Paths start in your working directory and must stay in Home. ' +
    'Use open . or xdg-open "./Friday notes.txt". Try open -a ' +
    Application.Files +
    ', open -a ' +
    Application.Settings +
    ' or open -n -a ' +
    Application.Terminal +
    ' for a new shell.',
  parse: async (words, name) => (await import('./open-input')).parseOpen(words, name),
}
