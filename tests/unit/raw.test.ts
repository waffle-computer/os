import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import wabt from 'wabt'

const EINTR = 27
const EIO = 29
const SIGWINCH = 28
const SIGNAL_INFO_BYTES = 24
const TIOCGWINSZ = 0x5413
const source = readFileSync(new URL('../e2e/raw.wat', import.meta.url), 'utf8')
const wat = (await wabt()).parseWat('raw.wat', source)
const guest = new WebAssembly.Module(wat.toBinary({}).buffer.slice())
wat.destroy()

const banner = '\x1b[?1hRAW\r\nsize 080x024\r\n'

const afterStartup = (...writes: number[]) => [undefined, undefined, ...writes]

function terminal(writeResults: readonly (number | undefined)[], paste?: string, keys = '\x04dq') {
  const input = new TextEncoder().encode(paste ? `p${paste}q` : keys)
  let offset = 0
  let memory: DataView
  let signal = 0
  let columns = 80
  let output = ''
  let writes = 0

  function resize() {
    signal = SIGWINCH
    columns--
  }

  function fd_read(_fd: number, iov: number, _count: number, result: number) {
    if (offset >= input.length) throw new Error('Guest read past q')
    const ptr = memory.getUint32(iov, true)
    const length = memory.getUint32(iov + 4, true)
    const end = input.length - 1 // Leave q for the next single-key read.
    let count = Math.min(length, offset === end ? 1 : end - offset)
    // Deliver a short first paste chunk together with a resize.
    if (paste && offset === 1) {
      count = 3
      resize()
    }
    new Uint8Array(memory.buffer, ptr, count).set(input.subarray(offset, offset + count))
    memory.setUint32(result, count, true)
    offset += count
    return 0
  }

  function fd_write(_fd: number, iov: number, _count: number, result: number) {
    const ptr = memory.getUint32(iov, true)
    const length = memory.getUint32(iov + 4, true)
    const accepted = writeResults[writes++] ?? length
    if (accepted > length) throw new Error('Scripted write exceeds the requested length')
    if (accepted === -EINTR) resize()
    if (accepted < 0) return -accepted
    output += new TextDecoder().decode(new Uint8Array(memory.buffer, ptr, accepted))
    memory.setUint32(result, accepted, true)
    return 0
  }

  function tty_ioctl(_fd: number, request: number, ptr: number) {
    if (request === TIOCGWINSZ) {
      memory.setUint16(ptr, 24, true)
      memory.setUint16(ptr + 2, columns, true)
    }
    return 0
  }

  function claim_signal(info: number) {
    if (signal) new Uint8Array(memory.buffer, info, SIGNAL_INFO_BYTES).fill(0)
    const pending = signal
    signal = 0
    return pending
  }

  const instance = new WebAssembly.Instance(guest, {
    wasi_snapshot_preview1: { fd_read, fd_write },
    runtime_proc: { tty_ioctl, claim_signal, signal: () => 0, process_id: () => 1, kill: () => 0 },
  })
  memory = new DataView((instance.exports.memory as WebAssembly.Memory).buffer)
  return {
    start: instance.exports._start as () => void,
    output: () => output,
    writes: () => writes,
  }
}

test('a resize during the banner produces one initial grid at the new size', () => {
  const tty = terminal([3, -EINTR])
  tty.start()
  expect(tty.output()).toBe('\x1b[?1hRAW\r\nsize 079x024\r\n004 100 ')
})

test('raw retries an interrupted echo and reports the resize before the next key', () => {
  const tty = terminal(afterStartup(-EINTR))
  tty.start()
  expect(tty.output()).toBe(banner + '004 size 079x024\r\n100 ')
})

test('raw completes short writes before reporting a resize, including during a size report', () => {
  const tty = terminal(afterStartup(2, -EINTR, 2, 6, -EINTR))
  tty.start()
  expect(tty.output()).toBe(banner + '004 size 079x024\r\nsize 078x024\r\n100 ')
})

test('raw keeps a successful short read count across an interrupted size report', () => {
  const tty = terminal(afterStartup(-EINTR), 'ab'.repeat(65536))
  tty.start()
  expect(tty.output()).toBe(banner + 'size 079x024\r\nsize 078x024\r\nintact\r\n')
})

for (const failure of [-EIO, 0]) {
  test(`raw traps without retry when fd_write returns ${failure}`, () => {
    const tty = terminal(afterStartup(failure))
    expect(tty.start).toThrow(WebAssembly.RuntimeError)
    expect(tty.writes()).toBe(3)
    expect(tty.output()).toBe(banner)
  })
}

test('an interruption before a cursor query produces a single initial grid', () => {
  const tty = terminal(afterStartup(-EINTR), undefined, 'vRq')
  tty.start()
  expect(tty.output()).toBe(
    banner + '\r\nCPR\r\nsize 079x024\r\n\x1b[?2004h\x1b[6n082 \r\nsize 079x024\r\n',
  )
})

test('an interruption after the cursor reply produces a single final grid', () => {
  const writes = [undefined, undefined, undefined, undefined, undefined, undefined, -EINTR]
  const tty = terminal(writes, undefined, 'vRq')
  tty.start()
  expect(tty.output()).toBe(
    banner + '\r\nCPR\r\nsize 080x024\r\n\x1b[?2004h\x1b[6n082 \r\nsize 079x024\r\n',
  )
})
