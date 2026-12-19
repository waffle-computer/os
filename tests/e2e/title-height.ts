import { expect, type Page } from '@playwright/test'
import { ShellMode } from '../../src/wm'

/** Change only the page's call to the built shell. A retry takes the next height. */
export async function titleHeights(page: Page, ...heights: number[]) {
  await page.route('**/assets/index-*.js', async (route) => {
    const response = await route.fetch()
    const source = await response.text()
    const call = '.desktop()'
    expect(source.split(call)).toHaveLength(2)
    const start = `.startShell("${ShellMode.Desktop}", {titleBarHeightPx: heights.shift()})`
    const body = `const heights = ${JSON.stringify(heights)};\n${source.replace(call, start)}`
    await route.fulfill({ response, body })
  })
}
