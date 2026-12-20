import { describe, expect, test } from 'bun:test'
import {
  InterfaceName,
  WaylandServer,
  WorkerInType,
  WorkerOutType,
  XdgWmBaseEvent,
  XdgWmBaseRequest,
  ZwpTextInputManagerV3Request,
  ZwpTextInputV3Request,
} from '../../../src/compositor'
import type { TextInputStateEvent } from '../../../src/compositor/ports'
import {
  acceptClient,
  bindWaylandGlobal,
  buildToplevelSetupBatch,
  decodeWaylandEvents,
  encodeWaylandReq,
} from '../../wayland-helpers'
import type { FakeElement } from '../wm/fake-dom'
import {
  createHostHarness,
  installHostGlobals,
  mapToplevel,
  WINDOW_ID,
  type HostHarness,
} from './host-harness'

const Id = { WmBase: 5, Seat: 6, Manager: 8, Surface: 10, TextInput: 16 } as const

const textInput = (opcode: number) =>
  encodeWaylandReq(Id.TextInput, InterfaceName.ZwpTextInputV3, opcode)
const TURN_ON = [textInput(ZwpTextInputV3Request.Enable), textInput(ZwpTextInputV3Request.Commit)]

/** A client with a window, and the text input that a toolkit binds whatever it shows. */
function connect({ bindsTextInput }: { readonly bindsTextInput: boolean }) {
  const states: Pick<TextInputStateEvent, 'surfaceId' | 'enabled'>[] = []
  const server = new WaylandServer({
    sink: {
      closeFd: () => {},
      onTextInputStateChanged: ({ surfaceId, enabled }) => states.push({ surfaceId, enabled }),
    },
  })
  const { transport, conn, send } = acceptClient(server)
  send(buildToplevelSetupBatch('editor'))
  if (bindsTextInput) {
    send(
      bindWaylandGlobal(6, InterfaceName.WlSeat, 7, Id.Seat),
      bindWaylandGlobal(11, InterfaceName.ZwpTextInputManagerV3, 1, Id.Manager),
      encodeWaylandReq(
        Id.Manager,
        InterfaceName.ZwpTextInputManagerV3,
        ZwpTextInputManagerV3Request.GetTextInput,
        [Id.TextInput, Id.Seat],
      ),
    )
  }
  transport.drainBytes()
  /** The answer to each ping that the client has received and not read before. */
  const pongs = () => {
    const pings = decodeWaylandEvents(transport.drainBytes(), {
      [Id.WmBase]: InterfaceName.XdgWmBase,
      [Id.TextInput]: InterfaceName.ZwpTextInputV3,
    }).filter(({ objectId, opcode }) => objectId === Id.WmBase && opcode === XdgWmBaseEvent.Ping)
    return pings.map(({ args }) =>
      encodeWaylandReq(Id.WmBase, InterfaceName.XdgWmBase, XdgWmBaseRequest.Pong, [
        args[0] as number,
      ]),
    )
  }
  /** Gives the window the keyboard, and returns the answer to the ping that comes with it. */
  const enter = () => {
    conn.sendKeyboardEnter(Id.Surface, [])
    return pongs()
  }
  return { states, send, enter, pongs, conn, dispose: () => server.dispose() }
}

describe('whether a client has a text field, once it has the keyboard', () => {
  test('is known at once without a text input', () => {
    const client = connect({ bindsTextInput: false })
    expect(client.enter()).toEqual([])
    expect(client.states).toEqual([{ surfaceId: Id.Surface, enabled: false }])
    client.dispose()
  })

  test('is known by the time the client answers a second ping', () => {
    const client = connect({ bindsTextInput: true })
    client.send(...client.enter())
    expect(client.states).toEqual([])
    const second = client.pongs()
    expect(second).toHaveLength(1)
    client.send(...second)
    expect(client.states).toEqual([{ surfaceId: Id.Surface, enabled: false }])
    expect(client.pongs()).toEqual([])
    client.dispose()
  })

  test('is said by a client that answers the first ping before it gets to the focus', () => {
    const client = connect({ bindsTextInput: true })
    client.send(...client.enter())
    client.send(...TURN_ON, ...client.pongs())
    expect(client.states).toEqual([{ surfaceId: Id.Surface, enabled: true }])
    client.dispose()
  })

  test('is said by the client itself when it has one', () => {
    const client = connect({ bindsTextInput: true })
    client.send(...TURN_ON, ...client.enter())
    client.send(...client.pongs())
    expect(client.states).toEqual([{ surfaceId: Id.Surface, enabled: true }])
    client.dispose()
  })

  test('is not read from the answer to an earlier turn with the keyboard', () => {
    const client = connect({ bindsTextInput: true })
    client.send(...client.enter())
    const early = client.pongs()
    client.conn.sendKeyboardLeave(Id.Surface)
    const late = client.enter()
    client.send(...early)
    expect(client.states).toEqual([])
    client.send(...late)
    client.send(...client.pongs())
    expect(client.states).toEqual([{ surfaceId: Id.Surface, enabled: false }])
    client.dispose()
  })
})

describe('the page focus when an app gets the keyboard', () => {
  installHostGlobals()

  const says = (
    h: HostHarness,
    enabled: boolean,
    surfaceId: number | null = 10,
    focusGen = 1,
    surfaceIncarnation: number | null = surfaceId === null ? null : 1,
  ) =>
    h.deliver({
      type: WorkerOutType.TextInputState,
      event: {
        connectionGen: 1,
        surfaceId,
        enabled,
        cursorRect: { x: 0, y: 0, width: 1, height: 18 },
      },
      surfaceIncarnation,
      focusGen,
    })

  /** An app's window, with the page's focus on an element of the kind `tag`. */
  async function openApp(tag: string) {
    let known = 0
    const h = createHostHarness({}, { onTextFieldKnown: () => known++ })
    await mapToplevel(h)
    const before = document.createElement(tag)
    before.focus()
    const focused = () => (document.activeElement as unknown as FakeElement).className
    return { h, before, focused, known: () => known }
  }
  const SURFACE = 'wayland-surface-host'
  const FIELD = 'wos-ime-input'

  test('stays in a text field until the app says that it has none', async () => {
    const { h, before, focused, known } = await openApp('textarea')
    expect(h.host.awaitsTextField(WINDOW_ID)).toBe(true)
    expect(document.activeElement).toBe(before)

    h.host.handleWindowFocusChanged(WINDOW_ID)
    expect(h.posted.at(-1)).toMatchObject({ type: WorkerInType.KeyboardEnter })
    expect(focused()).toBe(FIELD)
    expect(h.host.imeActive).toBe(false)
    h.host.restoreWindowDomFocus(WINDOW_ID)
    expect(focused()).toBe(FIELD)
    // Left over from before the app had the keyboard.
    says(h, false, null, 0)
    expect(h.host.awaitsTextField(WINDOW_ID)).toBe(true)
    expect(known()).toBe(0)

    says(h, false)
    expect(focused()).toBe(SURFACE)
    expect(h.host.awaitsTextField(WINDOW_ID)).toBe(false)
    expect(known()).toBe(1)
    h.dispose()
  })

  test('stays there when the app has a text field, also once that one is left', async () => {
    const { h, focused, known } = await openApp('textarea')
    h.host.handleWindowFocusChanged(WINDOW_ID)
    says(h, true)
    expect(focused()).toBe(FIELD)
    expect(h.host.imeActive).toBe(true)
    expect(h.host.awaitsTextField(WINDOW_ID)).toBe(false)
    expect(known()).toBe(1)

    says(h, false)
    expect(focused()).toBe(FIELD)
    expect(known()).toBe(1)
    h.dispose()
  })

  test('goes straight to the app from anything but a text field', async () => {
    const { h, focused, known } = await openApp('button')
    expect(h.host.awaitsTextField(WINDOW_ID)).toBe(false)
    h.host.handleWindowFocusChanged(WINDOW_ID)
    expect(focused()).toBe(SURFACE)
    says(h, false)
    expect(known()).toBe(0)
    h.dispose()
  })

  test('a late IME enable and cursor updates leave a host control in charge', async () => {
    const { h, known } = await openApp('textarea')
    h.host.handleWindowFocusChanged(WINDOW_ID)
    const ime = document.activeElement
    expect(h.host.acceptsInput(ime)).toBe(true)
    const input = document.createElement('input')
    input.focus()
    says(h, true)
    says(h, true)
    expect(document.activeElement).toBe(input)
    expect(known()).toBe(1)
    expect(h.host.acceptsInput(input)).toBe(false)
    expect(h.host.acceptsInput(ime)).toBe(false)
    expect(h.host.imeActive).toBe(false)
    h.host.restoreWindowDomFocus(WINDOW_ID)
    expect(document.activeElement).toBe(ime)
    expect(h.host.imeActive).toBe(true)
    expect(h.host.acceptsInput(ime)).toBe(true)
    h.dispose()
  })

  test('is left alone when it has moved on before the app answers', async () => {
    const { h, known } = await openApp('textarea')
    h.host.handleWindowFocusChanged(WINDOW_ID)
    const menu = document.createElement('button')
    menu.focus()
    says(h, false)
    expect(document.activeElement).toBe(menu)
    expect(known()).toBe(1)
    h.dispose()
  })
})
