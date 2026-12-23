import assert from 'node:assert/strict'
import { once } from 'node:events'
import type { Server } from 'node:http'

/** Opens `server` on a free local port. `close` also ends the answers under way. */
export async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address !== 'string')
  const close = async () => {
    const closed = new Promise((resolve) => server.close(resolve))
    server.closeAllConnections()
    await closed
  }
  return { origin: `http://127.0.0.1:${address.port}`, close }
}
