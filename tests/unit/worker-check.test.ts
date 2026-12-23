import { afterEach, beforeEach, expect, jest, spyOn, test } from 'bun:test'
import { BootOutcomeKind, OwnerLossReason, VfsError, VfsErrorCode } from '@waffle-os/runtime'
import { PresenceRole } from '@waffle-os/runtime/workspaces'
import { BOOT_WORKERS } from '../../scripts/update-contract'
import { download } from '../../src/session/download'
import { LifecycleEvent } from '../../src/session/host-control'
import { SystemLoad } from '../../src/session/load'
import { LINE_EDITOR_READS, ShellReadiness } from '../../src/session/shell-startup'
import { HaltReason, Phase, Remedy, type State } from '../../src/session/state'
import { ConfirmBar, type Prompt } from '../../src/ui/confirm-bar'
import { Recovery } from '../../src/ui/recovery'
import { StatusLine } from '../../src/ui/status'
import { RELOAD as RELOAD_LABEL, RETRY, UPDATED } from '../../src/update/panic'
import { checkWorkers } from '../../src/update/workers'
import { fixture, joining, RELOAD } from './fixture'
import { fakeFetch, markBuiltPage, missingFrom } from './fixtures/built-page'
import { ON_WINDOW, serveProcesses } from './fixtures/processes'

type Harness = ReturnType<typeof fixture>

const origin = 'https://os.example'
const FILES = ['/assets/support-ejKoQTsH.js', '/assets/fs-worker-DZcKyC8Q.js']
const NO_WORKER = 'The module worker could not start.'
const PANIC = {
  kind: BootOutcomeKind.INIT_EXITED,
  exit: { kind: 'exited', code: 1, status: 1 << 8 },
} as const
const original = { document: globalThis.document, location: globalThis.location }
const encode = (text: string) => new TextEncoder().encode(text)

interface Question {
  readonly signal: AbortSignal
  /** What the page showed when it asked. */
  readonly state?: State
  answer(response?: Response): void
}
/** What the page asked about its Workers. Each question stays open until the test answers it. */
let questions: Question[] = []
let asking: Harness | undefined
let request: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>>

beforeEach(() => {
  Object.assign(globalThis, { document: new EventTarget(), location: { origin } })
  markBuiltPage(BOOT_WORKERS, FILES)
  questions = []
  asking = undefined
  request = spyOn(globalThis, 'fetch')
  request.mockImplementation(
    fakeFetch((url, init) => {
      const { promise, resolve, reject } = Promise.withResolvers<Response>()
      const signal = init.signal!
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      const answer = (response = missingFrom(url)) => resolve(response)
      questions.push({ signal, state: asking?.session.state, answer })
      return promise
    }),
  )
})

afterEach(() => {
  request.mockRestore()
  Object.assign(globalThis, original)
})

const open = () => questions.filter(({ signal }) => !signal.aborted)

async function settle() {
  await Bun.sleep(5)
}

/** An update removed every Worker. */
async function prove() {
  for (const question of questions) question.answer()
  await settle()
}

function page(harness = fixture()) {
  harness.session.checkWorkers = checkWorkers
  asking = harness
  return harness
}

function until({ session }: Harness, done: (state: State) => boolean): Promise<void> {
  const reached = Promise.withResolvers<void>()
  session.onChange = (state) => {
    if (done(state)) reached.resolve()
  }
  return reached.promise
}

const isClosed = ({ phase, closing }: State) => phase === Phase.Closed && !closing

function workerless() {
  const h = page()
  h.platform.probeRuntimeSupport = async () => ({
    worker: false,
    sharedArrayBuffer: false,
    webgpu: false,
  })
  return h
}

async function failedStart() {
  const h = workerless()
  await h.session.open()
  expect(h.session.state).toMatchObject({ phase: Phase.Failed, message: NO_WORKER })
  return h
}

async function lostStorage(
  reason: typeof OwnerLossReason.Fault | typeof OwnerLossReason.StorageLost,
) {
  const h = page()
  h.session.observeLoad = (owner, run) => {
    if (owner === SystemLoad.Network) h.fs.onOwnershipLost!({ reason, message: 'Worker lost' })
    return run()
  }
  const failed = until(h, ({ phase }) => phase === Phase.Failed)
  await h.session.open()
  await failed
  return h
}

/** Init exits in the boot that runs now. */
async function panic(h: Harness) {
  const closed = until(h, isClosed)
  h.boots.at(-1)!.resolveOutcome(PANIC)
  await closed
  await settle()
  expect(h.session.state).toMatchObject({ phase: Phase.Closed, haltReason: HaltReason.InitExited })
}

async function panicked() {
  const h = page()
  await h.session.open()
  await panic(h)
  return h
}

const FAILURES = [
  ['a failed start', failedStart],
  ['storage lost before anything ran', () => lostStorage(OwnerLossReason.Fault)],
  ['init that exited before a shell', panicked],
] as const

for (const [name, fail] of FAILURES) {
  test(`${name} shows at once, and a proven update adds the reload`, async () => {
    const h = await fail()
    const { phase, message, haltReason } = h.session.state
    expect(open()).toHaveLength(FILES.length)
    // The page showed the failure before it asked for the first Worker.
    expect(questions[0]!.state).toMatchObject({ phase, message: message! })
    expect(h.session.state.remedy).not.toBe(Remedy.Reload)
    await prove()
    const { state } = h.session
    expect(state).toMatchObject({ phase, message: message!, remedy: Remedy.Reload })
    expect(state.haltReason).toBe(haltReason)
    expect(open()).toEqual([])
    void h.session.reloadUpdate(state)
    await settle()
    expect(h.events).toContain(RELOAD)
  })

  test(`a close ends the check of ${name}, and a late answer changes nothing`, async () => {
    const { session } = await fail()
    expect(open()).toHaveLength(FILES.length)
    await session.close()
    expect(open()).toEqual([])
    const { state } = session
    expect(state.phase).toBe(Phase.Closed)
    await prove()
    expect(session.state).toBe(state)
  })
}

/** The banner that the page shows for `state`. */
function banner(state: State): Prompt {
  let shown: Prompt | null = null
  const bar = new ConfirmBar({ open: () => {}, close: () => {} })
  bar.attach(() => ({ update: (prompt) => (shown = prompt), dispose: () => {} }))
  new Recovery(bar, new StatusLine(), {
    isCurrent: () => true,
    reload: () => {},
    reopen: () => {},
    eraseWorkspace: () => {},
    startFresh: () => {},
    settleFailedReset: async () => {},
    report: () => {},
  }).render(state)
  return shown!
}

const NO_SHARING = 'SharedArrayBuffer is unavailable across threads.'
for (const [name, status, title, detail, label] of [
  ['with', 404, UPDATED, NO_SHARING, RELOAD_LABEL],
  ['without', 200, NO_SHARING, undefined, RETRY],
] as const) {
  test(`a failure with a known cause keeps its message and offers ${label} ${name} the proof`, async () => {
    const h = page()
    h.platform.probeRuntimeSupport = async () => ({
      worker: true,
      sharedArrayBuffer: false,
      webgpu: false,
    })
    await h.session.open()
    expect(questions).toHaveLength(FILES.length)
    for (const { answer } of questions) answer(status === 200 ? new Response() : undefined)
    await settle()
    const { state } = h.session
    expect(state).toMatchObject({ phase: Phase.Failed, message: NO_SHARING })
    const prompt = banner(state)
    expect([prompt.title, prompt.detail]).toEqual([title, detail])
    expect(prompt.actions.map((action) => action.label)).toEqual([label])
    await h.session.close()
  })
}

test('a disk that lost its Worker is checked too', async () => {
  const h = page()
  h.platform.probeRuntimeSupport = async () => {
    throw new VfsError(VfsErrorCode.IoError, 'waffle-vfs-opfs', 'OPFS worker lost before open')
  }
  await h.session.open()
  await prove()
  expect(h.session.state).toMatchObject({ phase: Phase.Failed, remedy: Remedy.Reload })
  await h.session.close()
})

test('Retry and Reboot end the check', async () => {
  const retried = await failedStart()
  retried.platform.probeRuntimeSupport = page().platform.probeRuntimeSupport
  const rebooted = await panicked()
  expect(open()).toHaveLength(2 * FILES.length)
  for (const { session } of [retried, rebooted]) {
    await session.open()
    expect(session.state.phase).toBe(Phase.Ready)
  }
  expect(open()).toEqual([])
  await prove()
  for (const { session } of [retried, rebooted]) {
    expect(session.state.phase).toBe(Phase.Ready)
    await session.close()
  }
})

test('Retry after lost storage ends the check while the page loads again', async () => {
  const h = await lostStorage(OwnerLossReason.Fault)
  void h.session.open()
  await settle()
  expect(h.events).toContain(RELOAD)
  expect(open()).toEqual([])
  await h.session.close()
})

test('following another tab after Retry leaves no request', async () => {
  const h = await failedStart()
  h.presenceControl.autoStart = false
  void h.session.open()
  await settle()
  h.presences.at(-1)!.follow()
  await settle()
  expect(h.session.state.phase).toBe(Phase.Following)
  expect(open()).toEqual([])
  await prove()
  expect(h.session.state.phase).toBe(Phase.Following)
  await h.session.close()
})

test('a failed start that never shows, because another tab leads, is not checked', async () => {
  const h = workerless()
  h.presenceControl.abandonStarts = 1
  const { opened, presence } = await joining(h)
  presence.start()
  // The page hid, so presence looks for a leader again instead of ending.
  while (presence.state.role !== PresenceRole.Joining) await Bun.sleep(1)
  presence.follow()
  await settle()
  await opened
  expect(h.session.state.phase).toBe(Phase.Following)
  expect(open()).toEqual([])
  await h.session.close()
})

test('a close while init goes down starts no check', async () => {
  const h = page()
  await h.session.open()
  const down = until(h, ({ closing }) => closing === true)
  h.boots[0]!.resolveOutcome(PANIC)
  await down
  await h.session.close()
  await settle()
  expect(h.session.state.phase).toBe(Phase.Closed)
  expect(questions).toEqual([])
})

async function connectInit({ hostHub, boots }: Harness) {
  const { initImageGeneration: generation } = boots.at(-1)!.system
  const peer = hostHub!.connect({ pid: 1, generation })
  peer.send('{"role":"init-lifecycle"}\n')
  await peer.readLine()
  return peer
}

const SHELLS = [
  [
    'init reported',
    async (h: Harness) => {
      const peer = await connectInit(h)
      const { slavePath: tty, generation } = h.boots[0]!.consoleHandle
      const started = { event: LifecycleEvent.TtyStarted, tty, generation, pid: 7 }
      peer.send(JSON.stringify(started) + '\n')
    },
  ],
  [
    'only its prompt shows',
    async (h: Harness) => {
      h.boots[0]!.consoleHandle.pushOutput(encode(`${LINE_EDITOR_READS}~ $ `))
    },
  ],
  [
    'only the process list shows',
    async (h: Harness) => {
      const peer = await connectInit(h)
      peer.close()
      await peer.closed
    },
  ],
] as const

for (const [evidence, start] of SHELLS) {
  test(`init that exits after a shell which ${evidence} is not checked`, async () => {
    const h = page()
    if (evidence === 'only the process list shows') {
      h.session.firstWindowTitle = 'Terminal 1'
      serveProcesses(h.fs, new Map([[7, { terminal: ON_WINDOW }]]))
    }
    h.session.output = () => {}
    await h.session.open()
    await start(h)
    await Bun.sleep(50)
    await panic(h)
    expect(questions).toEqual([])
    await h.session.close()
  })
}

test('a terminal that only waited out its deadline is no sign of a shell', async () => {
  jest.useFakeTimers()
  const h = page()
  try {
    await h.session.open()
    jest.advanceTimersByTime(10 * 60_000)
    expect(h.session.console.readiness).toBe(ShellReadiness.Ready)
  } finally {
    jest.useRealTimers()
  }
  await panic(h)
  expect(open()).toHaveLength(FILES.length)
  await h.session.close()
})

test('init that exits in the boot after a reset is not checked', async () => {
  const h = page()
  await h.session.open()
  void h.session.resetHome()
  await until(h, ({ phase }) => phase === Phase.Ready)
  expect(h.session.state.message).toBe('Home reset.')
  expect(h.boots).toHaveLength(2)
  await panic(h)
  expect(questions).toEqual([])
  await h.session.close()
})

const PROGRAM = origin + '/programs/init.wasm'
for (const [answer, reply] of [
  ['502', async () => new Response(null, { status: 502 })],
  ['404', async () => new Response(null, { status: 404 })],
  ['no connection', () => Promise.reject(new TypeError('Failed to fetch'))],
] as const) {
  test(`a program whose download gets ${answer} keeps its own message`, async () => {
    const policy = { attempts: 3, stallMs: 1_000, backoffMs: 0 }
    const h = fixture(undefined, async (_runtime, _image, signal) => {
      await download(PROGRAM, 8, signal, {
        policy,
        request: async (_url, _init, read) => read(await reply()),
      })
      throw new Error('The download has to fail')
    })
    await page(h).session.open()
    expect(h.session.state).toMatchObject({ phase: Phase.Failed })
    expect(h.session.state.message).toMatch(/^(Download failed \(|Failed to fetch)/)
    expect(questions).toEqual([])
    await h.session.close()
  })
}

test('a cleared or damaged workspace keeps its own advice', async () => {
  const cleared = await lostStorage(OwnerLossReason.StorageLost)
  expect(cleared.session.state.remedy).toBe(Remedy.StartFresh)
  const damaged = page()
  damaged.platform.probeRuntimeSupport = async () => {
    throw new VfsError(VfsErrorCode.CorruptDisk, 'waffle-vfs-opfs', 'extent files, no meta')
  }
  await damaged.session.open()
  expect(damaged.session.state.remedy).toBe(Remedy.EraseWorkspace)
  expect(questions).toEqual([])
  for (const { session } of [cleared, damaged]) await session.close()
})

test('storage lost under a running system is not checked', async () => {
  const h = page()
  await h.session.open()
  const failed = until(h, ({ phase }) => phase === Phase.Failed)
  h.fs.onOwnershipLost!({ reason: OwnerLossReason.Fault, message: 'Worker lost' })
  await failed
  expect(questions).toEqual([])
  await h.session.close()
})
