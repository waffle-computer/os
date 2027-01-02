import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { preview } from '../../scripts/preview-server'
import { requestLog } from '../../scripts/request-log'

const dir = await mkdtemp(join(tmpdir(), 'waffle-request-log-'))
const root = join(dir, 'dist')

beforeAll(async () => {
  await mkdir(root)
  await writeFile(join(root, 'index.html'), 'index')
})

afterAll(() => rm(dir, { recursive: true }))

/** What two requests get from a server that writes its log to `path`. */
async function statuses(path: string) {
  const server = preview(root, 0, requestLog(path).record)
  try {
    const found = await fetch(server.url)
    const missing = await fetch(new URL('/missing.js', server.url))
    return [found.status, await found.text(), missing.status]
  } finally {
    await server.stop(true)
  }
}

test('the request log names each request when it arrives and when it is answered', async () => {
  const path = join(dir, 'new/server.log')
  expect(await statuses(path)).toEqual([200, 'index', 404])
  const lines = (await readFile(path, 'utf8')).trim().split('\n')
  expect(lines.map((line) => line.slice(line.indexOf(' ') + 1))).toEqual([
    '1 GET / asked',
    '1 GET / answered 200',
    '2 GET /missing.js asked',
    '2 GET /missing.js answered 404',
  ])
})

test.each([
  ['the log is a directory', () => dir],
  ['its directory cannot be made', () => join(root, 'index.html/server.log')],
])('answers stay the same when %s', async (_, path) => {
  const warning = spyOn(console, 'error').mockImplementation(() => {})
  try {
    expect(await statuses(path())).toEqual([200, 'index', 404])
    expect(warning).toHaveBeenCalledTimes(1)
    expect(warning.mock.calls[0]![0]).toStartWith('The request log stopped: ')
  } finally {
    warning.mockRestore()
  }
})
