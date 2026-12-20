import type { Page } from '@playwright/test'
import { build } from 'vite'
import type { ShellModeValue } from '../../src/wm'
import { shellOptions } from './shell-options'

interface StructuralBundle {
  readonly code: string
  readonly css: string
}

/** The alternate consumer stays in memory, outside the production graph. */
async function bundle(entry = 'tests/consumers/prompts.ts'): Promise<string> {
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

async function bundleStructural(): Promise<StructuralBundle> {
  const output = await build({
    configFile: false,
    logLevel: 'error',
    build: {
      write: false,
      lib: { entry: 'tests/consumers/structural.ts', formats: ['iife'], name: 'presenters' },
    },
  })
  const result = Array.isArray(output) ? output[0] : output
  if (!result || !('output' in result)) throw new Error('Missing prompt consumer')
  const css = result.output.find((file) => file.fileName.endsWith('.css'))
  if (css?.type !== 'asset' || typeof css.source !== 'string') {
    throw new Error('Missing shell styles')
  }
  return { code: result.output[0].code, css: css.source }
}

let built: Promise<string> | undefined

let shell: Promise<string> | undefined

let structural: Promise<StructuralBundle> | undefined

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
  const { code, css } = await (structural ??= bundleStructural())
  await page.route('**/assets/index-*.css', (route) =>
    route.fulfill({ contentType: 'text/css', body: css }),
  )
  await shellOptions(page, code, '{ present: presenters.present }')
}

let touch: Promise<string> | undefined

export async function touchConsumer(page: Page, mode?: ShellModeValue) {
  const code = await (touch ??= bundle('tests/consumers/touch.ts'))
  await shellOptions(page, code, '{ present: presenters.present }', mode)
}
