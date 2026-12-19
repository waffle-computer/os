import { describe, expect, test } from 'bun:test'
import {
  InterfaceName,
  WaylandServer,
  WlDisplayRequest,
  WlKeyboardEvent,
  WlKeyboardKeymapFormat,
  WlSeatRequest,
  type ClientTransport,
} from '../../../src/compositor'
import { MockWaylandClient } from './mock-client'

const SEAT = 3
const KEYBOARDS = [4, 5]
const FIRST = { fdHandle: 41, size: 100 }
const SECOND = { fdHandle: 42, size: 200 }

describe('a keymap that replaces another', () => {
  function serve() {
    const closed: number[] = []
    const server = new WaylandServer({ sink: { closeFd: (fd) => closed.push(fd) } })
    server.setKeymap(FIRST)

    /** Connects an app with two keyboards. `send` decides when what it is sent arrives. */
    function connect(send?: ClientTransport['send']) {
      const client = new MockWaylandClient()
      const { transport } = client
      const arrive: ClientTransport['send'] = (bytes, fds) => {
        void transport.send(bytes, fds)
        return send?.(bytes, fds)
      }
      const connection = server.accept({ ...transport, send: arrive })
      const requests = [
        client.req(1, InterfaceName.WlDisplay, WlDisplayRequest.GetRegistry, [2]),
        client.bind(6, InterfaceName.WlSeat, 7, SEAT),
        ...KEYBOARDS.map((id) =>
          client.req(SEAT, InterfaceName.WlSeat, WlSeatRequest.GetKeyboard, [id]),
        ),
      ]
      client.ifaceById.set(2, InterfaceName.WlRegistry)
      for (const id of KEYBOARDS) client.ifaceById.set(id, InterfaceName.WlKeyboard)
      for (const { bytes } of requests) connection.feed(bytes)
      server.dispatchTurn()
      return { client, connection }
    }

    return { server, closed, connect }
  }

  /** The keymaps that each keyboard was told of since the last look. */
  function keymapsOf(client: MockWaylandClient) {
    const keymaps = client
      .drainEvents()
      .filter(({ objectId, opcode }) => {
        return KEYBOARDS.includes(objectId) && opcode === WlKeyboardEvent.Keymap
      })
      .map(({ objectId, args }) => [objectId, ...args])
    return keymaps
  }

  const toEveryKeyboard = ({ fdHandle, size }: typeof FIRST) =>
    KEYBOARDS.map((id) => [id, WlKeyboardKeymapFormat.XkbV1, fdHandle, size])

  test('goes to every keyboard, and to the ones that come later', () => {
    const { server, connect } = serve()
    const early = [connect(), connect()]
    for (const { client } of early) expect(keymapsOf(client)).toEqual(toEveryKeyboard(FIRST))
    server.setKeymap(SECOND)
    for (const { client } of early) expect(keymapsOf(client)).toEqual(toEveryKeyboard(SECOND))
    expect(keymapsOf(connect().client)).toEqual(toEveryKeyboard(SECOND))
    server.dispose()
  })

  test('has the old file closed once, when no app waits for it any more', async () => {
    const { server, closed, connect } = serve()
    const arrivals: (() => void)[] = []
    const isOld = (fds?: readonly number[]) => fds?.includes(FIRST.fdHandle)
    connect()
    connect((_bytes, fds) => {
      return isOld(fds) ? new Promise<void>((resolve) => arrivals.push(resolve)) : undefined
    })
    expect(arrivals).toHaveLength(KEYBOARDS.length)
    server.setKeymap(SECOND)
    for (const arrive of arrivals) {
      await Promise.resolve()
      expect(closed).toEqual([])
      arrive()
    }
    await new Promise((resolve) => setTimeout(resolve))
    expect(closed).toEqual([FIRST.fdHandle])
    server.dispose()
  })

  test('has the old file closed also when an app that waits for it goes away', async () => {
    const { server, closed, connect } = serve()
    const losses: (() => void)[] = []
    connect((_bytes, fds) => {
      if (!fds?.includes(FIRST.fdHandle)) return undefined
      return new Promise<void>((_, reject) => losses.push(() => reject(new Error('gone'))))
    })
    server.setKeymap(SECOND)
    expect(closed).toEqual([])
    for (const lose of losses) lose()
    await new Promise((resolve) => setTimeout(resolve))
    expect(closed).toEqual([FIRST.fdHandle])
    expect(server.connectionCount).toBe(0)
    server.dispose()
  })
})
