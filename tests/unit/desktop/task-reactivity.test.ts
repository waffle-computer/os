import { expect, mock, test } from 'bun:test'
import { Workspaces } from '../../../src/desktop/actions'
import { LayoutMode, MAIN_OUTPUT, WmCommandKind as Op, type LayoutModeValue } from '../../../src/wm'
import { addTerminal, clearLog, createViews } from '../wm/harness'

const HANG_CAP = 20_000

// The taskbar observer needs Solid's client scheduler. Bun defaults to Solid's server renderer.
test(
  'task identity and registration with the Solid client scheduler',
  () => {
    const scenario = './tests/unit/desktop/task-reactivity-scenario.ts'
    const child = Bun.spawnSync([process.execPath, '--conditions=browser', 'test', scenario], {
      stdout: 'ignore',
      stderr: 'pipe',
      timeout: HANG_CAP,
      killSignal: 'SIGKILL',
    })
    const output = Bun.stripANSI(child.stderr.toString())
    expect(child.success, output).toBe(true)
    expect(output).toContain('3 pass')
  },
  HANG_CAP * 2,
)

test('initial workspaces publish one selection with the admitted shell still focused', () => {
  const h = createViews()
  const { engine, views, abort, log } = h
  try {
    h.mount(addTerminal('shell'))
    clearLog(log)
    const setLayout = mock((layout: LayoutModeValue, output = MAIN_OUTPUT) =>
      engine.run([{ kind: Op.SetLayout, layout, output }]),
    )
    const spaces = new Workspaces({ engine, views, setLayout }, abort.signal)
    const original = spaces.current().activeWorkspaceId
    const selections: string[] = []
    engine.frame.subscribe((frame) => {
      selections.push(frame.outputs.get(MAIN_OUTPUT)!.activeWorkspaceId)
    }, abort.signal)
    setLayout.mockImplementationOnce(() => {
      throw new Error('Layout rejected')
    })
    expect(() => spaces.initialize(LayoutMode.Tiling)).toThrow('Layout rejected')
    expect(selections).toEqual([])
    spaces.initialize(LayoutMode.Tiling)
    expect(selections).toEqual([original])
    expect(log.focusChanged).toEqual([])
    expect(engine.focusedId).toBe('shell')
    expect(spaces.current().layout).toBe(LayoutMode.Tiling)
    expect(spaces.current().workspaces.map((space) => space.id)).toEqual([
      original,
      'desk-1',
      'desk-2',
    ])
    spaces.initialize(LayoutMode.Floating)
    expect(selections).toEqual([original])
    expect(spaces.current().layout).toBe(LayoutMode.Tiling)
    spaces.add()
    expect(spaces.current().activeWorkspaceId).toBe('desk-3')
  } finally {
    abort.abort()
  }
})
