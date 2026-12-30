import { expect, test } from 'bun:test'
import { Scenario } from './fixtures/desktop'
import { FULL_OUTPUT } from './full-output'

// The page entry starts on import. Give each document its own module graph and global objects.
const PAGE_CAP_MS = 20_000
for (const name of Object.values(Scenario)) {
  test(
    name,
    async () => {
      const page = Bun.spawn(
        [process.execPath, 'test', './tests/unit/desktop-scenario.ts', '-t', `^${name}$`],
        {
          env: FULL_OUTPUT,
          stdout: 'ignore',
          stderr: 'pipe',
          timeout: PAGE_CAP_MS,
          killSignal: 'SIGKILL',
        },
      )
      const [output, code] = await Promise.all([new Response(page.stderr).text(), page.exited])
      expect({ code, signal: page.signalCode, output }).toMatchObject({ code: 0, signal: null })
      expect(Bun.stripANSI(output)).toContain(`(pass) ${name}`)
    },
    PAGE_CAP_MS * 2,
  )
}
