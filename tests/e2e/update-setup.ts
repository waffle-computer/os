import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** One scratch directory per Playwright invocation for update stages and warm profile seeds. */
export default async function setup() {
  const [updateRoot, seedRoot] = await Promise.all([
    mkdtemp(join(tmpdir(), 'waffle-update-')),
    mkdtemp(join(tmpdir(), 'wos-seed-')),
  ])
  process.env.WAFFLE_UPDATE_DIR = updateRoot
  process.env.WAFFLE_E2E_SEED_DIR = seedRoot
  return async () => {
    await Promise.all([
      rm(updateRoot, { recursive: true, force: true, maxRetries: 10 }),
      rm(seedRoot, { recursive: true, force: true, maxRetries: 10 }),
    ])
  }
}
