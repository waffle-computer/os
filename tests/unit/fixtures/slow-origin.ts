declare const self: Worker

const ANSWER_DELAY_MS = 20

/** Serves `body` from its own thread, so a test can block the downloading thread meanwhile. */
self.onmessage = (event: MessageEvent<{ requests: Int32Array; body: Uint8Array<ArrayBuffer> }>) => {
  const { requests, body } = event.data
  const server = Bun.serve({
    port: 0,
    async fetch() {
      Atomics.add(requests, 0, 1)
      await Bun.sleep(ANSWER_DELAY_MS)
      return new Response(body)
    },
  })
  self.postMessage(server.url.href)
}
