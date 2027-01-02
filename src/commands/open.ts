import { DesktopProgram } from '../session/desktop-command'
import { Kind, type OpenInput } from './contract'
import type { Command } from './declaration'

export const Open: Command<OpenInput> = {
  id: DesktopProgram.Open,
  aliases: [DesktopProgram.XdgOpen],
  aliasUsage: { [DesktopProgram.XdgOpen]: 'PATH' },
  title: 'Open app or file',
  kind: Kind.Effect,
  usage: '[-n] [-a APP] [PATH]',
  parse: async (words, name) => (await import('./cli-inputs')).parseOpen(words, name),
}
