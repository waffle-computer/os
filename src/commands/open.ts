import { DesktopProgram } from '../session/commands/desktop-command'
import { Kind, type OpenInput } from './contract'
import type { Command } from './declaration'

export const Open: Command<OpenInput> = {
  id: DesktopProgram.Open,
  aliases: [DesktopProgram.XdgOpen],
  title: 'Open app or file',
  kind: Kind.Effect,
  grammar: async () => (await import('./open-input')).open,
}
