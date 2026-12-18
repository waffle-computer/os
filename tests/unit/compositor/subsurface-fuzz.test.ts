import { describe, test } from 'bun:test'
import { installPage } from './page-harness'
import { SubsurfaceFuzz } from './subsurface-fuzz'

const SEEDS = 40
const HANG_CAP_MS = 60_000

describe('random subsurface clients', () => {
  const page = installPage()

  for (let seed = 1; seed <= SEEDS; seed++) {
    test(
      `show what the Wayland rules say, seed ${seed}`,
      () => new SubsurfaceFuzz(page(), seed).run(),
      HANG_CAP_MS,
    )
  }
})
