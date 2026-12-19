import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** One scratch directory per Playwright invocation. Only the update specs populate it. */
export default async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'waffle-update-'))
  process.env.WAFFLE_UPDATE_DIR = root
  return () => rm(root, { recursive: true, force: true })
}
