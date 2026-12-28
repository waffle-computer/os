import { expect, type Page } from '@playwright/test'
import { parseSync, Visitor, type CallExpression } from 'oxc-parser'
import { ShellMode, type ShellModeValue } from '../../src/shell-mode'
import { pinShell } from './navigation'

type Options = string | ((presentation: string) => string) | { readonly titleBarHeightPx: string }

/** Read the emitted calls, including the presentation expression if the minifier inlined it. */
function starts(source: string) {
  const parsed = parseSync('index.js', source)
  expect(parsed.errors).toEqual([])
  const calls: CallExpression[] = []
  new Visitor({
    CallExpression(call) {
      const { callee } = call
      if (callee.type !== 'MemberExpression' || callee.computed) return
      if (callee.property.name === 'startPage') calls.push(call)
    },
  }).visit(parsed.program)
  expect(calls).toHaveLength(2)
  const select = (entry: string) => {
    const matching = calls.filter(({ arguments: args }) => {
      const first = args[0]
      const member = first?.type === 'CallExpression' ? first.callee : first
      return (
        member?.type === 'MemberExpression' && !member.computed && member.property.name === entry
      )
    })
    expect(matching, entry).toHaveLength(1)
    const call = matching[0]!
    expect(call.arguments).toHaveLength(1)
    return call
  }
  return {
    [ShellMode.Console]: select('consoleTarget'),
    [ShellMode.Desktop]: select('desktopTarget'),
  }
}

function inject(source: string, mode: ShellModeValue, options: Options) {
  const call = starts(source)[mode]
  const text = (node: { start: number; end: number }) => source.slice(node.start, node.end)
  const start = text(call.callee)
  const target = call.arguments[0]!
  const replace = (code: string) => source.slice(0, call.start) + code + source.slice(call.end)
  if (mode === ShellMode.Console) {
    if (typeof options !== 'string') throw new Error('Console has no Desktop presentation')
    return replace(`${start}(${text(target)}, ${options})`)
  }
  if (target.type !== 'CallExpression') throw new Error('Missing desktopTarget call')
  expect(target.arguments).toHaveLength(1)
  const desktop = text(target.callee)
  if (typeof options === 'string') return replace(`${start}(${desktop}(), ${options})`)
  if (typeof options === 'object')
    return replace(
      `${start}(${desktop}(undefined, {titleBarHeightPx: ${options.titleBarHeightPx}}))`,
    )
  const value = options(text(target.arguments[0]!))
  return replace(
    `(({presentation, ...overrides}) => ${start}(${desktop}(presentation), overrides))(${value})`,
  )
}

/** Select the real boot target via the URL. Only its presentation is replaced. */
export async function shellOptions(
  page: Page,
  setup: string,
  options: Options,
  mode: ShellModeValue = ShellMode.Desktop,
  times?: number,
) {
  pinShell(page, mode)
  await page.route(
    '**/assets/index-*.js',
    async (route) => {
      const response = await route.fetch()
      const source = inject(await response.text(), mode, options)
      await route.fulfill({ response, body: setup + '\n' + source })
    },
    { times },
  )
}
