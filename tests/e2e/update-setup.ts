import { mkdirSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LOCK_PORT_ENV, RM_OPTIONS, startCoordinator } from './warm-coordinator'
import { RUN_DIR_ENV, SEED_DIR_ENV } from './warm-profile'

const UPDATE_PREFIX = 'waffle-update-'
const RUN_PREFIX = 'wos-'
const SEED_SUBDIR = 's'

/** One scratch root and lock coordinator per Playwright run for updates, seeds, and profile clones. */
export default async function setup() {
  const [updateRoot, runRoot, coordinator] = await Promise.all([
    mkdtemp(join(tmpdir(), UPDATE_PREFIX)),
    mkdtemp(join(tmpdir(), RUN_PREFIX)),
    startCoordinator(),
  ])
  const seedRoot = join(runRoot, SEED_SUBDIR)
  mkdirSync(seedRoot, { recursive: true })
  process.env.WAFFLE_UPDATE_DIR = updateRoot
  process.env[RUN_DIR_ENV] = runRoot
  process.env[SEED_DIR_ENV] = seedRoot
  process.env[LOCK_PORT_ENV] = String(coordinator.port)
  return async () => {
    await coordinator.close()
    await Promise.all([rm(updateRoot, RM_OPTIONS), rm(runRoot, RM_OPTIONS)])
  }
}
