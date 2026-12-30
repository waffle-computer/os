import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { preview } from './preview-server'

const REPORT_MS = 10_000
const log = process.env.REQUEST_LOG
let requests = 0

function note(text: string) {
  appendFileSync(log!, `${new Date().toISOString()} ${text}\n`)
}

/** A trace names the requests that a page waits for. This tells whether they got here. */
function record(request: Request, response: Promise<Response>) {
  const name = `${++requests} ${request.method} ${new URL(request.url).pathname}`
  note(`${name} asked`)
  void response
    .then(({ status }) => status, String)
    .then((outcome) => note(`${name} answered ${outcome}`))
}

const server = preview(
  join(import.meta.dir, '../desktop-preview/dist'),
  undefined,
  log ? record : undefined,
)

if (log) {
  mkdirSync(dirname(log), { recursive: true })
  // An answered request stays open until its last byte is sent.
  setInterval(() => note(`${server.pendingRequests} requests open`), REPORT_MS)
}
