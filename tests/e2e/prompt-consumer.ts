import type { Page } from '@playwright/test'
import { build } from 'vite'
import type { ShellModeValue } from '../../src/wm'
import { shellOptions } from './shell-options'

/** The alternate consumer stays in memory, outside the production graph. */
async function bundle(entry = 'tests/consumers/prompts.ts', structuralPage?: Page) {
  const output = await build({
    configFile: false,
    logLevel: 'error',
    build: {
      write: false,
      lib: { entry, formats: ['iife'], name: 'presenters' },
    },
  })
  const result = Array.isArray(output) ? output[0] : output
  if (!result || !('output' in result)) throw new Error('Missing prompt consumer')
  if (structuralPage) {
    const css = result.output.find((file) => file.fileName.endsWith('.css'))
    if (css?.type !== 'asset' || typeof css.source !== 'string')
      throw new Error('Missing shell styles')
    const body = css.source
    await structuralPage.route('**/assets/index-*.css', (route) =>
      route.fulfill({ contentType: 'text/css', body }),
    )
  }
  return result.output[0].code
}

let built: Promise<string> | undefined

let shell: Promise<string> | undefined

export async function shellConsumer(page: Page, mode?: ShellModeValue, times?: number) {
  const code = await (shell ??= bundle('tests/consumers/shell.ts'))
  await shellOptions(page, code, 'presenters.shell()', mode, times)
}

export async function promptConsumer(page: Page, mode?: ShellModeValue) {
  const code = await (built ??= bundle())
  await shellOptions(page, code, '{ prompts: presenters.prompts }', mode)
}

export async function switchPrompts(page: Page, name: string) {
  await page.getByRole('button', { name: name + ' prompts' }).click()
}

export async function failFirstPresenter(page: Page) {
  const code = await (built ??= bundle())
  await shellOptions(
    page,
    code + '\nlet firstMount = true;',
    `{
    prompts(context, signal) {
      presenters.prompts(context, signal)
      if (!firstMount) return
      firstMount = false
      throw new Error('Presenter setup failed')
    }
  }`,
  )
}

export async function structuralConsumer(page: Page) {
  const code = await bundle('tests/consumers/structural.ts', page)
  await shellOptions(page, code, '{ present: presenters.present }')
}

let touch: Promise<string> | undefined

export async function touchConsumer(page: Page, mode?: ShellModeValue) {
  const code = await (touch ??= bundle('tests/consumers/touch.ts'))
  await shellOptions(page, code, '{ present: presenters.present }', mode)
}
