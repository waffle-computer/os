import { afterEach, beforeEach, expect, test } from 'bun:test'
import { SelectionPipeBridge } from '../../../src/compositor/clipboard/selection-pipes'
import {
  LocalListenerClient,
  LocalOp,
  LocalSocketTransport,
} from '../../../src/compositor/local-port'

interface Write {
  readonly id: number
  readonly data: Uint8Array
  readonly handles?: readonly string[]
}

function recordWrites() {
  const { port1, port2 } = new MessageChannel()
  const listener = new LocalListenerClient(port2, () => {})
  const writes: Write[] = []
  let firstCount: number | undefined
  port1.onmessage = ({ data: write }: MessageEvent<Write>) => {
    writes.push(write)
    const count = firstCount ?? write.data.byteLength
    firstCount = undefined
    port1.postMessage({ op: LocalOp.Reply, id: write.id, errno: 0, count })
  }
  return {
    listener,
    writes,
    shortWrite(count: number) {
      firstCount = count
    },
    dispose() {
      listener.close()
      port1.close()
    },
  }
}

let port: ReturnType<typeof recordWrites>

beforeEach(() => {
  port = recordWrites()
})

afterEach(() => port.dispose())

function backingBytes() {
  return port.writes.reduce((sum, write) => sum + write.data.buffer.byteLength, 0)
}

function writtenText() {
  const decoder = new TextDecoder()
  return port.writes.map(({ data }) => decoder.decode(data))
}

test('a 1 MiB selection sends only the bytes of each 64 KiB pipe chunk', async () => {
  const bridge = new SelectionPipeBridge()
  const chunks = Array.from({ length: 16 }, (_, i) => String.fromCharCode(65 + i).repeat(65_536))
  const text = chunks.join('')
  bridge.setHostClipboardText(text)
  await bridge.writeHostClipboardToPipe(port.listener, 'pipe', () => {})

  expect(writtenText()).toEqual(chunks)
  expect(backingBytes()).toBe(text.length)
})

test('a short pipe write leaves the selection intact for the retry and the next paste', async () => {
  const bridge = new SelectionPipeBridge()
  bridge.setHostClipboardText('abcdefgh')
  port.shortWrite(3)
  await bridge.writeHostClipboardToPipe(port.listener, 'first', () => {})
  await bridge.writeHostClipboardToPipe(port.listener, 'second', () => {})

  expect(writtenText()).toEqual(['abcdefgh', 'defgh', 'abcdefgh'])
  expect(backingBytes()).toBe(8 + 5 + 8)
})

test('a short socket send retries only the unsent bytes and sends handles once', async () => {
  const socket = new LocalSocketTransport(
    port.listener,
    { op: LocalOp.Accepted, client: 1, credentials: { pid: 10, uid: 1000, gid: 1000 } },
    () => 'file',
  )
  const frame = new Uint8Array(65_532)
  const accepted = 60_000
  frame.fill(1, accepted)
  port.shortWrite(accepted)
  await socket.send(frame, [9])

  expect(port.writes.map(({ handles }) => handles)).toEqual([['file'], undefined])
  expect(port.writes[0]!.data).toEqual(frame)
  expect(port.writes[1]!.data).toEqual(frame.subarray(accepted))
  expect(backingBytes()).toBe(frame.byteLength * 2 - accepted)
})
