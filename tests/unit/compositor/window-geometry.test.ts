import { describe, expect, test } from 'bun:test'
import {
  InterfaceName,
  WaylandServer,
  WlCompositorRequest,
  WlDisplayEvent,
  WlDisplayRequest,
  WlShmFormat,
  WlShmPoolRequest,
  WlShmRequest,
  WlSubcompositorRequest,
  WlSubsurfaceRequest,
  WlSurfaceRequest,
  XdgSurfaceError,
  XdgSurfaceEvent,
  XdgSurfaceRequest,
  XdgWmBaseRequest,
} from '../../../src/compositor'
import type { Rect } from '../../../src/compositor/ports'
import { MockWaylandClient } from './mock-client'

const ROOT = 20
const XDG_SURFACE = 21
const CHILD = 24
const SUBSURFACE = 25
const POOL = 30
const FIRST_BUFFER = 40

/** A client whose window is drawn with buffers of any size, on one subsurface if it wants. */
function setupClient() {
  /** The window geometry as the host is told it, by commits of the root and between them. */
  const geometries: (Rect | null)[] = []
  let rootCommits = 0
  const server = new WaylandServer({
    sink: {
      closeFd: () => {},
      onSurfaceCommitted: (events) => {
        const root = events.find((event) => event.surfaceId === ROOT)
        if (!root) return
        rootCommits++
        geometries.push(root.windowGeometry)
      },
      onWindowGeometryChanged: ({ windowGeometry }) => geometries.push(windowGeometry),
    },
  })
  const client = new MockWaylandClient()
  const conn = server.accept(client.transport)
  let nextBuffer = FIRST_BUFFER

  const send = (objectId: number, opcode: number, args: number[] = []) => {
    const message = client.req(objectId, client.ifaceById.get(objectId)!, opcode, args)
    conn.feed(message.bytes, message.fds)
    conn.dispatchBatch()
  }
  const create = (id: number, iface: string, from: number, opcode: number, args: number[]) => {
    client.ifaceById.set(id, iface)
    send(from, opcode, args)
  }

  create(2, InterfaceName.WlRegistry, 1, WlDisplayRequest.GetRegistry, [2])
  const globals = client
    .drainEvents()
    .filter((event) => event.objectId === 2)
    .map(({ args }) => ({ name: args[0] as number, iface: args[1] as string }))
  const bind = (iface: string, version: number, id: number) => {
    const { name } = globals.find((entry) => entry.iface === iface)!
    conn.feed(client.bind(name, iface, version, id).bytes)
    conn.dispatchBatch()
  }
  bind(InterfaceName.WlCompositor, 6, 10)
  bind(InterfaceName.WlShm, 1, 11)
  bind(InterfaceName.XdgWmBase, 6, 12)
  bind(InterfaceName.WlSubcompositor, 1, 13)
  create(ROOT, InterfaceName.WlSurface, 10, WlCompositorRequest.CreateSurface, [ROOT])
  create(XDG_SURFACE, InterfaceName.XdgSurface, 12, XdgWmBaseRequest.GetXdgSurface, [
    XDG_SURFACE,
    ROOT,
  ])
  create(22, InterfaceName.XdgToplevel, XDG_SURFACE, XdgSurfaceRequest.GetToplevel, [22])
  const commit = (surface = ROOT) => send(surface, WlSurfaceRequest.Commit)

  /** Commits without a buffer, and answers the configure that brings. */
  const open = () => {
    commit()
    const { args } = client
      .drainEvents()
      .find(
        (event) => event.objectId === XDG_SURFACE && event.opcode === XdgSurfaceEvent.Configure,
      )!
    send(XDG_SURFACE, XdgSurfaceRequest.AckConfigure, [args[0] as number])
  }
  open()
  create(POOL, InterfaceName.WlShmPool, 11, WlShmRequest.CreatePool, [POOL, 701, 1 << 20])

  const attach = (width: number, height: number, surface = ROOT) => {
    const id = nextBuffer++
    create(id, InterfaceName.WlBuffer, POOL, WlShmPoolRequest.CreateBuffer, [
      id,
      0,
      width,
      height,
      width * 4,
      WlShmFormat.Argb8888,
    ])
    send(surface, WlSurfaceRequest.Attach, [id, 0, 0])
  }
  const draw = (width: number, height: number, surface = ROOT) => {
    attach(width, height, surface)
    commit(surface)
  }

  return {
    conn,
    open,
    commit,
    attach,
    draw,
    geometries,
    rootCommits: () => rootCommits,
    last: () => geometries.at(-1),
    /** The code of the protocol error the client was killed with. */
    error: () =>
      client
        .drainEvents()
        .find((event) => event.objectId === 1 && event.opcode === WlDisplayEvent.Error)?.args[1],
    set: (x: number, y: number, width: number, height: number) =>
      send(XDG_SURFACE, XdgSurfaceRequest.SetWindowGeometry, [x, y, width, height]),
    unmap: () => {
      send(ROOT, WlSurfaceRequest.Attach, [0, 0, 0])
      commit()
    },
    /** Puts a subsurface of this size at `x,y`; it shows with the root's next commit. */
    addChild: (x: number, y: number, width: number, height: number) => {
      create(CHILD, InterfaceName.WlSurface, 10, WlCompositorRequest.CreateSurface, [CHILD])
      create(SUBSURFACE, InterfaceName.WlSubsurface, 13, WlSubcompositorRequest.GetSubsurface, [
        SUBSURFACE,
        CHILD,
        ROOT,
      ])
      send(SUBSURFACE, WlSubsurfaceRequest.SetPosition, [x, y])
      draw(width, height, CHILD)
    },
    desyncChild: () => send(SUBSURFACE, WlSubsurfaceRequest.SetDesync),
    moveChild: (x: number, y: number) => send(SUBSURFACE, WlSubsurfaceRequest.SetPosition, [x, y]),
    dispose: () => server.dispose(),
  }
}

describe('The window geometry a commit reports', () => {
  const cases: {
    readonly name: string
    readonly run: (client: ReturnType<typeof setupClient>) => void
    readonly expected: Rect | null
  }[] = [
    {
      name: 'is the whole surface when the client never set one',
      run: (client) => client.draw(200, 100),
      expected: { x: 0, y: 0, width: 200, height: 100 },
    },
    {
      name: 'is the part the client set, with its shadow left out',
      run: (client) => {
        client.set(12, 10, 176, 70)
        client.draw(200, 100)
      },
      expected: { x: 12, y: 10, width: 176, height: 70 },
    },
    {
      name: 'stays as it was set while later frames say nothing about it',
      run: (client) => {
        client.set(12, 10, 176, 70)
        client.draw(200, 100)
        client.draw(200, 100)
      },
      expected: { x: 12, y: 10, width: 176, height: 70 },
    },
    {
      name: 'changes on a commit that brings no new buffer',
      run: (client) => {
        client.draw(200, 100)
        client.set(5, 5, 100, 50)
        client.commit()
      },
      expected: { x: 5, y: 5, width: 100, height: 50 },
    },
    {
      name: 'reaches no further than the surface',
      run: (client) => {
        client.set(-10, 20, 500, 500)
        client.draw(200, 100)
      },
      expected: { x: 0, y: 20, width: 200, height: 80 },
    },
    {
      name: 'is cut once, to the image on screen when the client set it',
      run: (client) => {
        client.draw(200, 100)
        client.set(10, 10, 280, 180)
        client.commit()
        client.draw(300, 200)
      },
      expected: { x: 10, y: 10, width: 190, height: 90 },
    },
    {
      name: 'is cut again when the client sets it again',
      run: (client) => {
        client.draw(200, 100)
        client.set(10, 10, 280, 180)
        client.commit()
        client.set(10, 10, 280, 180)
        client.draw(300, 200)
      },
      expected: { x: 10, y: 10, width: 280, height: 180 },
    },
    {
      name: 'covers the subsurfaces of a client that never set one',
      run: (client) => {
        client.addChild(-20, 90, 100, 50)
        client.draw(200, 100)
      },
      expected: { x: -20, y: 0, width: 220, height: 140 },
    },
    {
      name: 'follows a subsurface that moves',
      run: (client) => {
        client.addChild(-20, 90, 100, 50)
        client.draw(200, 100)
        client.moveChild(150, -30)
        client.commit()
      },
      expected: { x: 0, y: -30, width: 250, height: 130 },
    },
    {
      name: 'may start above the surface, on a title bar drawn by a subsurface',
      run: (client) => {
        client.addChild(0, -30, 200, 30)
        client.set(0, -30, 200, 130)
        client.draw(200, 100)
      },
      expected: { x: 0, y: -30, width: 200, height: 130 },
    },
    {
      name: 'is gone with the window, and not back when it opens again',
      run: (client) => {
        client.set(12, 10, 176, 70)
        client.draw(200, 100)
        client.unmap()
        expect(client.last()).toBeNull()
        client.open()
        client.draw(200, 100)
      },
      expected: { x: 0, y: 0, width: 200, height: 100 },
    },
  ]

  for (const { name, run, expected } of cases) {
    test(name, () => {
      const client = setupClient()
      try {
        run(client)
        expect(client.conn.dead).toBe(false)
        expect(client.last()).toEqual(expected)
      } finally {
        client.dispose()
      }
    })
  }

  test('holds its size while the buffer shrinks and grows around it', () => {
    const client = setupClient()
    const window = { x: 12, y: 10, width: 320, height: 240 }
    client.set(12, 10, 320, 240)
    client.draw(350, 270)
    client.draw(300, 220)
    client.draw(350, 270)
    expect(client.geometries.slice(-3)).toEqual([window, window, window])
    client.dispose()
  })

  test('may not lie outside everything the client draws', () => {
    const client = setupClient()
    client.set(500, 500, 10, 10)
    client.draw(200, 100)
    expect(client.error()).toBe(XdgSurfaceError.InvalidSize)
    client.dispose()
  })
})

describe('A subsurface that draws without its window', () => {
  function setupDesynchronizedChild() {
    const client = setupClient()
    client.addChild(280, 0, 140, 50)
    client.draw(320, 240)
    client.desyncChild()
    expect(client.last()).toEqual({ x: 0, y: 0, width: 420, height: 240 })
    return client
  }

  test('resizes a window that never set its geometry', () => {
    const client = setupDesynchronizedChild()
    const commits = client.rootCommits()
    client.draw(20, 50, CHILD)
    expect(client.last()).toEqual({ x: 0, y: 0, width: 320, height: 240 })
    client.draw(200, 50, CHILD)
    expect(client.last()).toEqual({ x: 0, y: 0, width: 480, height: 240 })
    expect(client.rootCommits()).toBe(commits)
    client.dispose()
  })

  test('says nothing when the window stays as it is', () => {
    const client = setupDesynchronizedChild()
    const told = client.geometries.length
    client.draw(140, 60, CHILD)
    expect(client.geometries).toHaveLength(told)
    client.dispose()
  })

  test('leaves a geometry the client set alone', () => {
    const client = setupDesynchronizedChild()
    client.set(0, 0, 320, 240)
    client.commit()
    client.draw(20, 50, CHILD)
    expect(client.last()).toEqual({ x: 0, y: 0, width: 320, height: 240 })
    client.draw(200, 50, CHILD)
    expect(client.last()).toEqual({ x: 0, y: 0, width: 320, height: 240 })
    client.dispose()
  })

  test('leaves what the window has not committed yet to its own commit', () => {
    const client = setupDesynchronizedChild()
    client.attach(600, 400)
    client.set(5, 5, 590, 390)
    client.moveChild(0, 0)
    client.draw(60, 50, CHILD)
    expect(client.last()).toEqual({ x: 0, y: 0, width: 340, height: 240 })
    client.commit()
    expect(client.last()).toEqual({ x: 5, y: 5, width: 590, height: 390 })
    client.dispose()
  })
})
