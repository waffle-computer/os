import { expect, type Page } from '@playwright/test'
import { ShellMode, type ShellModeValue } from '../../src/wm'

/** Change only the page's call to the built shell. */
export async function shellOptions(
  page: Page,
  setup: string,
  options: string,
  mode: ShellModeValue = ShellMode.Desktop,
  times?: number,
) {
  await page.route(
    '**/assets/index-*.js',
    async (route) => {
      const response = await route.fetch()
      const source = await response.text()
      const call = /\.desktop\([\w$]+,\{presentation:[^{}]+\}\)/
      expect(source.split(call)).toHaveLength(2)
      const start = `.desktop("${mode}", ${options})`
      await route.fulfill({ response, body: setup + '\n' + source.replace(call, start) })
    },
    { times },
  )
}
