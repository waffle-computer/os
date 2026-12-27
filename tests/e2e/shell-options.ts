import { expect, type Page } from '@playwright/test'
import { ShellMode, type ShellModeValue } from '../../src/wm'

/** Change only the page's call to the built shell. */
export async function shellOptions(
  page: Page,
  setup: string,
  options: string | ((presentation: string) => string),
  mode: ShellModeValue = ShellMode.Desktop,
  times?: number,
) {
  await page.route(
    '**/assets/index-*.js',
    async (route) => {
      const response = await route.fetch()
      const source = await response.text()
      const call = /\.desktop\([\w$]+,\{presentation:([^{}]+)\}\)/g
      const matches = Array.from(source.matchAll(call))
      expect(matches).toHaveLength(1)
      const value = typeof options === 'string' ? options : options(matches[0]![1]!)
      const start = `.desktop("${mode}", ${value})`
      await route.fulfill({ response, body: setup + '\n' + source.replace(call, () => start) })
    },
    { times },
  )
}
