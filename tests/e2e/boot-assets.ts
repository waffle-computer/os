import assert from 'node:assert/strict'
import { PageLoad, type Owner } from '../../scripts/update-contract'
import { requiredAssets } from '../required-assets'

export function entry(owner: Owner, dist = 'dist'): string {
  return requiredAssets(dist, owner)[0]!
}

/** The page and firmware load together and share the terminal font stylesheet. */
export function bootStyle(
  owner: typeof PageLoad.Page | typeof PageLoad.Bootloader,
  dist = 'dist',
): string {
  const other = owner === PageLoad.Page ? PageLoad.Bootloader : PageLoad.Page
  const shared = requiredAssets(dist, other)
  const path = requiredAssets(dist, owner).find(
    (file) => file.endsWith('.css') && !shared.includes(file),
  )
  assert(path, `Missing ${owner} stylesheet`)
  return path
}
