import { join } from 'node:path'
import { preview } from './preview-server'
import { requestLog } from './request-log'

const REPORT_MS = 10_000
const path = process.env.REQUEST_LOG
const log = path ? requestLog(path) : undefined
const server = preview(join(import.meta.dir, '../desktop-preview/dist'), undefined, log?.record)

if (log) {
  // An answered request stays open until its last byte is sent.
  setInterval(() => log.note(`${server.pendingRequests} requests open`), REPORT_MS)
}
