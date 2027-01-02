import { DesktopProgram } from '../session/commands/desktop-command'
import { Flag, invalidArguments, isName } from '../session/commands/desktop-options'
import { Application, type OpenInput } from './contract'
import type { Arguments, Grammar } from './declaration'

const Option = { Application: '-a', Additional: '-n' } as const

function parseOpen(args: readonly string[], name: string): Arguments<OpenInput> {
  if (name === DesktopProgram.XdgOpen) {
    const path = args[0] === Flag.End ? args[1] : args[0]
    const single = args[0] === Flag.End ? args.length === 2 : args.length === 1 && isName(path)
    if (!single || !path) return invalidArguments('Usage: xdg-open PATH')
    return { ok: true, input: { path } }
  }
  const input: { app?: string; path?: string; additional?: boolean } = {}
  let options = true
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!
    if (options && word === Flag.End) {
      options = false
      continue
    }
    const app = options && word === Option.Application
    const additional = options && word === Option.Additional
    if (app && (input.app || !isName(args[i + 1])))
      return invalidArguments('Choose one app with -a APP.')
    if (additional && input.additional) return invalidArguments('Use -n only once.')
    if (app) {
      input.app = args[++i]
      continue
    }
    if (additional) {
      input.additional = true
      continue
    }
    if (!word || input.path || (options && !isName(word)))
      return invalidArguments('Choose one path.')
    input.path = word
  }
  if (!input.path && !input.app)
    return invalidArguments('Give a path or choose an app with -a APP.')
  return { ok: true, input }
}

export const open: Grammar<Arguments<OpenInput>> = {
  usage: '[-n] [-a APP] [PATH]',
  aliasUsage: { [DesktopProgram.XdgOpen]: 'PATH' },
  details:
    'Run waffle list for available apps. Paths start in your working directory and must stay in Home. ' +
    'Use open . or xdg-open "./Friday notes.txt". Try open -a ' +
    Application.Files +
    ', open -a ' +
    Application.Settings +
    ' or open -n -a ' +
    Application.Terminal +
    ' for a new shell.',
  parse: parseOpen,
}
