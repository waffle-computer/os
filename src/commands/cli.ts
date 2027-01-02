import type { DesktopProgram } from '../session/commands/desktop-command'
import type { HostCommandWriter } from '../session/host-commands'
import { Kind, refused, type Outcome, type Result } from './contract'
import type { Declaration } from './declaration'
import { cliWords, Flag, invalidArguments } from '../session/commands/desktop-options'
import { writeResult } from './cli-output'

const HELP = 'help'
type Invocation =
  | { readonly ok: true; readonly kind: Kind; run(): Outcome }
  | Extract<Result, { ok: false }>
type Words = ReturnType<typeof cliWords>

function names({ id, aliases }: Declaration) {
  return [id].concat(aliases ?? [])
}

async function usage(command: Declaration) {
  const grammar = await command.grammar()
  const choices = names(command).map((name) => {
    const suffix = grammar.aliasUsage?.[name] ?? grammar.usage
    return (name + ' ' + suffix).trimEnd()
  })
  const summary = '  ' + choices.join(' or ') + '   ' + command.title
  return grammar.details ? summary + '\n    ' + grammar.details : summary
}

async function help(declarations: readonly Declaration[]): Promise<Invocation> {
  const lines = ['Usage: waffle COMMAND [--json]'].concat(
    await Promise.all(declarations.map(usage)),
  )
  return { ok: true, kind: Kind.Look, run: () => ({ ok: true, help: lines.join('\n') }) }
}

function match(words: readonly string[], declarations: readonly Declaration[]) {
  let found: { command: Declaration; name: string; count: number } | undefined
  const routes = declarations.flatMap((command) =>
    names(command).map((name) => ({ command, name })),
  )
  for (const { command, name } of routes) {
    const path = name.split(' ')
    if (found && found.count >= path.length) continue
    if (path.every((word, i) => words[i] === word)) found = { command, name, count: path.length }
  }
  return found
}

async function resolve(
  { words, malformed }: Words,
  declarations: readonly Declaration[],
): Promise<Invocation> {
  if (malformed) return invalidArguments('Invalid arguments. Use waffle help.')
  if (words.length === 1 && (words[0] === HELP || words[0] === Flag.Help)) return help(declarations)
  const route = match(words, declarations)
  if (!route) return invalidArguments('Use waffle help to list desktop commands.')
  const { command, name, count } = route
  const args = words.slice(count)
  if (args.length === 1 && args[0] === Flag.Help) return help([command])
  const parsed = (await command.grammar()).parse(args, name)
  if (!parsed.ok) return parsed
  return { ok: true, kind: command.kind, run: parsed.run }
}

const FAILED = 'The desktop command failed.'

/** Resolve aliases and validate arguments before checking a caller's permitted kind. */
export async function parseCli(
  cmd: DesktopProgram,
  argv: readonly string[],
  declarations: readonly Declaration[],
  refusal?: string,
): Promise<Invocation & { readonly json: boolean }> {
  const input = cliWords(cmd, argv)
  const { json } = input
  if (refusal !== undefined) return { json, ok: false, error: refusal }
  try {
    return { json, ...(await resolve(input, declarations)) }
  } catch {
    return { json, ok: false, error: FAILED }
  }
}

export async function runCli(
  cmd: DesktopProgram,
  argv: readonly string[],
  writer: HostCommandWriter,
  declarations: readonly Declaration[],
  refusal?: string,
): Promise<void> {
  const { json, ...command } = await parseCli(cmd, argv, declarations, refusal)
  if (!command.ok) return writeResult(writer, json, command)
  const result = await Promise.try(command.run).catch(() => refused(FAILED))
  await writeResult(writer, json, result)
}
