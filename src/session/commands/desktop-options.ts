import { DesktopProgram } from './desktop-command'

export const Flag = { Json: '--json', Help: '--help', End: '--' } as const

export function invalidArguments(error: string) {
  return { ok: false, error, usage: true } as const
}

/** A path after -- is literal even when it happens to be a global option. */
export function cliWords(cmd: DesktopProgram, argv: readonly string[]) {
  const words: string[] = cmd === DesktopProgram.Waffle ? [] : [cmd]
  let json = false
  let options = true
  let malformed = false
  for (const word of argv) {
    if (!word || !word.isWellFormed() || word.includes('\0')) malformed = true
    if (word === Flag.End) options = false
    if (options && word === Flag.Json) {
      malformed ||= json
      json = true
      continue
    }
    words.push(word)
  }
  return { json, words, malformed }
}

export function isName(value: string | undefined): value is string {
  return Boolean(value && !value.startsWith('-'))
}
