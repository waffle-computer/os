import type { Page } from '@playwright/test'
import { shellOptions } from './shell-options'

/** A retry takes the next height. */
export function titleHeights(page: Page, ...heights: number[]) {
  return shellOptions(
    page,
    `const heights = ${JSON.stringify(heights)};`,
    '{titleBarHeightPx: heights.shift()}',
  )
}
