declare const self: Worker

interface Setup {
  requests: Int32Array
  body: Uint8Array<ArrayBuffer>
}

/** Serves `body` from its own thread once a second message arrives, and counts the requests. */
const answer = Promise.withResolvers<void>()
self.onmessage = (event: MessageEvent<Setup>) => {
  const { requests, body } = event.data
  const server = Bun.serve({
    port: 0,
    async fetch() {
      Atomics.add(requests, 0, 1)
      await answer.promise
      return new Response(body)
    },
  })
  self.onmessage = () => answer.resolve()
  self.postMessage(server.url.href)
}
