import { expect, test } from 'bun:test'
import { parseSync, Visitor } from 'oxc-parser'

/** The desktop presentation can read the engine but must send edits through its command port. */
function directWrites(file: string, code: string) {
  const writes: string[] = []
  const { errors, program } = parseSync(file, code)
  if (errors.length) throw new Error(errors[0]!.message)
  new Visitor({
    CallExpression({ callee }) {
      if (callee.type !== 'MemberExpression' || callee.computed) return
      const target = code.slice(callee.object.start, callee.object.end)
      const name = callee.property.name
      if (name === 'run' && /(?:^|\.)#?engine$/.test(target)) writes.push(target + '.run')
      if (name === 'chooseTheme' && file !== 'src/desktop/preferences/theme-command.ts')
        writes.push(name)
      if (name === 'newTerminal' && file !== 'src/desktop/live.ts') writes.push(name)
    },
  }).visit(program)
  return writes
}

test('desktop controls cannot bypass the action owners', async () => {
  expect(
    directWrites(
      'button.ts',
      'engine.run([]); wm.engine.run([]); settings.chooseTheme(t); host.newTerminal()',
    ),
  ).toEqual(['engine.run', 'wm.engine.run', 'chooseTheme', 'newTerminal'])
  const glob = new Bun.Glob('src/desktop/**/*.{ts,tsx}')
  const failures: string[] = []
  for (const file of glob.scanSync('.')) {
    const writes = directWrites(file, await Bun.file(file).text())
    if (writes.length) failures.push(file + ' calls ' + writes.join(', '))
  }
  expect(failures).toEqual([])
})
