import { describe, test } from 'bun:test'
import { installPage } from './page-harness'
import { PixelFuzz } from './pixel-fuzz'
import { SubsurfaceFuzz } from './subsurface-fuzz'

const SEEDS = 40
const HANG_CAP_MS = 60_000

const CLIENTS = [
  {
    name: 'random subsurface clients',
    does: 'show what the Wayland rules say',
    Client: SubsurfaceFuzz,
  },
  {
    name: 'random clients that draw real pixels',
    does: 'see only whole frames on the page',
    Client: PixelFuzz,
  },
]

describe.each(CLIENTS)('$name', ({ does, Client }) => {
  const page = installPage()

  for (let seed = 1; seed <= SEEDS; seed++) {
    test(`${does}, seed ${seed}`, () => new Client(page(), seed).run(), HANG_CAP_MS)
  }
})
