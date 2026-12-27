import { expect, test } from 'bun:test'
import { WindowKind } from '../../../src/wm'

// Bun normally resolves Solid's server build, whose render effects run only once.
const HANG_CAP = 20_000

test(
  'the live taskbar follows delayed terminal and Wayland registrations',
  async () => {
    const result = Bun.spawn(
      [
        process.execPath,
        '--conditions=browser',
        'test',
        './tests/unit/desktop/task-recovery-scenario.ts',
      ],
      { stdout: 'ignore', stderr: 'pipe', timeout: HANG_CAP, killSignal: 'SIGKILL' },
    )
    const [output, code] = await Promise.all([new Response(result.stderr).text(), result.exited])
    expect({ code, signal: result.signalCode, output }).toMatchObject({ code: 0, signal: null })
    for (const kind of [WindowKind.Terminal, WindowKind.Wayland])
      expect(Bun.stripANSI(output)).toContain('(pass) task after delayed recovery of ' + kind)
  },
  HANG_CAP * 2,
)
