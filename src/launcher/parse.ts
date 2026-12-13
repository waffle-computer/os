import { parse, type Word, type WordPart } from 'unbash'

export const Builtin = {
  Cd: 'cd',
  Pwd: 'pwd',
  Export: 'export',
  Unset: 'unset',
  Help: 'help',
  Packages: 'pkg',
  Reset: 'reset',
  Exit: 'exit',
  Reboot: 'reboot',
  Poweroff: 'poweroff',
  Status: 'status',
  Save: 'save',
} as const
const Node = {
  Command: 'Command',
  Word: 'Word',
  Assignment: 'Assignment',
  Literal: 'Literal',
  Single: 'SingleQuoted',
  Double: 'DoubleQuoted',
} as const

function unsupported(): never {
  throw new Error('Use one command with literal arguments. Type help for examples.')
}

function literal(part: WordPart): boolean {
  if (part.type === Node.Double) return part.parts.every(literal)
  return part.type === Node.Literal || part.type === Node.Single
}

function value(word: Word) {
  if (word.text.startsWith('~') || word.parts?.some((part) => !literal(part))) unsupported()
  return word.value
}

export function parseLine(line: string) {
  if (/[\r\n]/.test(line) || line.includes('\0')) unsupported()
  if (!line.trim()) return
  const { commands, errors } = parse(line)
  const statement = commands[0]
  if (errors?.length || commands.length !== 1 || !statement || statement.background) unsupported()
  const { command } = statement
  if (command.type !== Node.Command || !command.name || command.prefix.length) unsupported()
  if (line.slice(0, command.pos).trim() || line.slice(command.end).trim()) unsupported()
  const name = value(command.name)
  if (!name) unsupported()
  const args = command.suffix.map((arg) => {
    if (arg.type === Node.Word) return value(arg)
    if (arg.type !== Node.Assignment || name !== Builtin.Export || arg.append || arg.index)
      unsupported()
    if (arg.value.type !== Node.Word) unsupported()
    return `${arg.name}=${value(arg.value)}`
  })
  return { name, args }
}
