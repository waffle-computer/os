import type { Page } from '@playwright/test'
import { build } from 'vite'
import type { ShellModeValue } from '../../src/wm'
import { shellOptions } from './shell-options'

/** The alternate consumer stays in memory, outside the production graph. */
async function bundle(entry = 'tests/consumers/prompts.ts') {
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
  return result.output[0].code
}

let built: Promise<string> | undefined

let shell: Promise<string> | undefined

export async function shellConsumer(page: Page, mode?: ShellModeValue) {
  const code = await (shell ??= bundle('tests/consumers/shell.ts'))
  await shellOptions(page, code, '{ present: presenters.present }', mode)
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
