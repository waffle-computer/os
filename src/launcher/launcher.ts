import type { Session } from '../session/session'
import { environment, Exit } from '../session/foreground'
import { Builtin, parseLine } from './parse'

const Read = { Submit: 'submit', Interrupt: 'interrupt', End: 'end' } as const
const PackageAction = { List: 'list', Install: 'install' } as const
const PWD = 'PWD'
const NAME = /^[a-zA-Z_][a-zA-Z_0-9]*$/
const GREETING = "Waffle OS  ·  Command launcher\r\nTry ls, python3 -c 'print(6 * 7)' or help"
const HELP = [
  'Run one command at a time. Quote spaces or escape them with a backslash.',
  'No pipes, redirection, expansions or background jobs.',
  'Try touch note, ls, find . -name note or clear.',
  'cd [path]   pwd   export [NAME=value ...]   unset NAME ...',
  'pkg list   pkg install NAME   reset   exit',
].join('\r\n')

type LaunchSession = Pick<
  Session,
  'state' | 'resolveDirectory' | 'listPrograms' | 'installProgram' | 'runForeground' | 'close'
>
type Answer =
  | { kind: typeof Read.Submit; text: string }
  | { kind: typeof Read.Interrupt | typeof Read.End }
interface Ports {
  signal?: AbortSignal
  prompt: (prompt: string, signal?: AbortSignal) => Promise<Answer>
  output: (text: string) => void
  reset: () => Promise<void>
}

function noArgs(args: string[]) {
  if (args.length) throw new Error('This command takes no arguments.')
}

function changes() {
  const env: Record<string, string> = Object.create(null)
  const unset = new Set<string>()
  function assign(key: string, value: string) {
    env[key] = value
    unset.delete(key)
  }
  function remove(names: string[]) {
    if (!names.length || !names.every((name) => NAME.test(name)))
      throw new Error('Use unset NAME ...')
    for (const name of names) {
      delete env[name]
      unset.add(name)
    }
  }
  function update(args: string[]) {
    const entries = args.map((arg) => {
      const index = arg.indexOf('=')
      const name = arg.slice(0, index)
      if (index < 1 || !NAME.test(name)) throw new Error('Use export NAME=value ...')
      return [name, arg.slice(index + 1)] as const
    })
    for (const [key, value] of entries) assign(key, value)
  }
  return { env, unset, assign, remove, update }
}

export async function runLauncher(
  session: LaunchSession,
  { prompt, output, reset, signal }: Ports,
) {
  const defaults = session.state.defaults!
  const vars = changes()
  let cwd = defaults.cwd
  const print = (text: string) => {
    if (!signal?.aborted) output(text + '\r\n')
  }
  const effective = () => environment(defaults.env, vars)

  async function packages(args: string[]) {
    const [action, name] = args
    if (action === PackageAction.List && args.length === 1) {
      for (const entry of session.listPrograms()) print(`${entry.name}  ${entry.state.kind}`)
      return
    }
    if (action !== PackageAction.Install || !name || args.length !== 2)
      throw new Error('Use pkg list or pkg install NAME')
    await session.installProgram(name, effective().PATH ?? '')
    print(`${name} ready`)
  }

  async function execute(name: string, args: string[]) {
    switch (name) {
      case Builtin.Cd: {
        const target = args[0] ?? effective().HOME
        if (!target || args.length > 1)
          throw new Error('Use cd [path]. Without a path, set HOME first.')
        cwd = await session.resolveDirectory(target, cwd)
        vars.assign(PWD, cwd)
        return
      }
      case Builtin.Pwd:
        noArgs(args)
        return print(cwd)
      case Builtin.Export:
        if (args.length) return vars.update(args)
        for (const [key, value] of Object.entries(effective())) print(`${key}=${value}`)
        return
      case Builtin.Unset:
        return vars.remove(args)
      case Builtin.Packages:
        return packages(args)
      case Builtin.Help:
        noArgs(args)
        return print(HELP)
      case Builtin.Reset:
        noArgs(args)
        return reset()
    }
    const result = await session.runForeground(name, args, {
      cwd,
      env: vars.env,
      unset: vars.unset,
      signal,
    })
    if (result.kind === Exit.Failed) print(`${name} could not start (${result.error})`)
    if (result.kind === Exit.Signaled) print(`${name} stopped by signal ${result.code}`)
    if (result.kind === Exit.Exited && result.code)
      print(`${name} exited with status ${result.code}`)
    if (result.kind === Exit.Cancelled) print(`${name} cancelled`)
  }

  print(GREETING)
  while (!signal?.aborted) {
    const location = cwd === defaults.cwd ? '~' : cwd
    const read = await prompt(`${location} $ `, signal).catch((error) => {
      if (!signal?.aborted) throw error
    })
    if (!read || signal?.aborted) return
    if (read.kind === Read.End) return session.close()
    if (read.kind !== Read.Submit) continue
    try {
      const command = parseLine(read.text)
      if (!command) continue
      if (command.name === Builtin.Exit) {
        noArgs(command.args)
        return session.close()
      }
      await execute(command.name, command.args)
    } catch (error) {
      print(error instanceof Error ? error.message : String(error))
    }
  }
}
