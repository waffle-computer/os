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
  /** Gives the window the keyboard, and returns what the client answers its ping with. */
  const enter = () => {
    conn.sendKeyboardEnter(Id.Surface, [])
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
  return { states, send, enter, conn, dispose: () => server.dispose() }
}

describe('whether a client has a text field, once it has the keyboard', () => {
  test('is known at once without a text input', () => {
    const client = connect({ bindsTextInput: false })
    expect(client.enter()).toEqual([])
    expect(client.states).toEqual([{ surfaceId: Id.Surface, enabled: false }])
    client.dispose()
  })

  test('is known by the time the client answers a ping', () => {
    const client = connect({ bindsTextInput: true })
    const [pong] = client.enter()
    expect(client.states).toEqual([])
    client.send(pong!)
    expect(client.states).toEqual([{ surfaceId: Id.Surface, enabled: false }])
    client.dispose()
  })

  test('is said by the client itself when it has one', () => {
    const client = connect({ bindsTextInput: true })
    const [pong] = client.enter()
    client.send(
      textInput(ZwpTextInputV3Request.Enable),
      textInput(ZwpTextInputV3Request.Commit),
      pong!,
    )
    expect(client.states).toEqual([{ surfaceId: Id.Surface, enabled: true }])
    client.dispose()
  })

  test('is not read from the answer to an earlier turn with the keyboard', () => {
    const client = connect({ bindsTextInput: true })
    const [early] = client.enter()
    client.conn.sendKeyboardLeave(Id.Surface)
    const [late] = client.enter()
    client.send(early!)
    expect(client.states).toEqual([])
    client.send(late!)
    expect(client.states).toEqual([{ surfaceId: Id.Surface, enabled: false }])
    client.dispose()
  })
})

describe('the page focus when an app gets the keyboard', () => {
  installHostGlobals()

  const says = (h: HostHarness, enabled: boolean, surfaceId: number | null = 10) =>
    h.deliver({
      type: WorkerOutType.TextInputState,
      event: {
        connectionGen: 1,
        surfaceId,
        enabled,
        cursorRect: { x: 0, y: 0, width: 1, height: 18 },
      },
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
    says(h, false, null)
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
