import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

/** A trace names the requests that a page waits for. This log tells whether they got here. */
export function requestLog(path: string) {
  let requests = 0
  let working = true

  /** The log only watches. When it can't be written, the server goes on without it. */
  function attempt(write: () => void) {
    if (!working) return
    try {
      write()
    } catch (error) {
      working = false
      console.error(`The request log stopped: ${error}`)
    }
  }

  const note = (text: string) =>
    attempt(() => appendFileSync(path, `${new Date().toISOString()} ${text}\n`))

  attempt(() => mkdirSync(dirname(path), { recursive: true }))

  return {
    note,
    record(request: Request, response: Promise<Response>) {
      const name = `${++requests} ${request.method} ${new URL(request.url).pathname}`
      note(`${name} asked`)
      void response
        .then(({ status }) => status, String)
        .then((outcome) => note(`${name} answered ${outcome}`))
    },
  }
}
