import { expect, test } from 'bun:test'

const HANG_CAP = 20_000

// Client reactivity is opt-in under Bun. The regular suite also exercises the server store.
test(
  'gallery updates with the Solid client scheduler',
  async () => {
    const scenario = './tests/unit/desktop/preference-view-scenario.ts'
    const child = Bun.spawn([process.execPath, '--conditions=browser', 'test', scenario], {
      stdout: 'ignore',
      stderr: 'pipe',
      timeout: HANG_CAP,
      killSignal: 'SIGKILL',
    })
    const [log, code] = await Promise.all([new Response(child.stderr).text(), child.exited])
    expect(code, log).toBe(0)
    expect(Bun.stripANSI(log)).toContain('2 pass')
  },
  HANG_CAP * 2,
)
