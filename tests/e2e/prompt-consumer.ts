import { resolve } from 'node:path'
import type { Page } from '@playwright/test'
import { build } from 'vite'
import { checkSources } from '../../scripts/console-graph'
import { PageLoad } from '../../scripts/update-contract'
import { ShellMode, type ShellModeValue } from '../../src/shell-mode'
import { bootStyle } from './boot-assets'
import { shellOptions } from './shell-options'

const Consumer = {
  Desktop: 'tests/consumers/shell.ts',
  Console: 'tests/consumers/console.ts',
  Prompts: 'tests/consumers/prompts.ts',
  Structural: 'tests/consumers/structural.ts',
  Touch: 'tests/consumers/touch.ts',
} as const
type Consumer = (typeof Consumer)[keyof typeof Consumer]

/** The injected code is invisible to the request recorder. Check its imports before inlining it. */
async function bundle(entry: Consumer) {
  const output = await build({
    configFile: false,
    logLevel: 'error',
    plugins: [
      {
        name: 'check-console-consumer',
        buildEnd(error) {
          if (error || entry === Consumer.Desktop || entry === Consumer.Structural) return
          const root = resolve(entry)
          if (!this.getModuleInfo(root)) throw new Error('Missing consumer entry ' + root)
          checkSources(root, (id) => this.getModuleInfo(id))
        },
      },
    ],
    build: {
      write: false,
      lib: { entry, formats: ['iife'], name: 'presenters' },
    },
  })
  const result = Array.isArray(output) ? output[0] : output
  if (!result || !('output' in result)) throw new Error('Missing consumer ' + entry)
  const css = result.output.find((file) => file.fileName.endsWith('.css'))
  return { code: result.output[0].code, css: css?.type === 'asset' ? css.source : undefined }
}

const bundles = new Map<Consumer, ReturnType<typeof bundle>>()

function consumer(entry: Consumer) {
  const built = bundles.get(entry) ?? bundle(entry)
  bundles.set(entry, built)
  return built
}

export async function shellConsumer(
  page: Page,
  mode: ShellModeValue = ShellMode.Desktop,
  times?: number,
) {
  const { code } = await consumer(mode === ShellMode.Console ? Consumer.Console : Consumer.Desktop)
  await shellOptions(page, code, 'presenters.shell()', mode, times)
}

export async function promptConsumer(page: Page, mode?: ShellModeValue) {
  const { code } = await consumer(Consumer.Prompts)
  await shellOptions(page, code, '{ prompts: presenters.prompts }', mode)
}

export async function switchPrompts(page: Page, name: string) {
  await page.getByRole('button', { name: name + ' prompts' }).click()
}

export async function failFirstPresenter(page: Page) {
  const { code } = await consumer(Consumer.Prompts)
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
  const { code, css } = await consumer(Consumer.Structural)
  if (typeof css !== 'string') throw new Error('Missing shell styles')
  await page.route('**' + bootStyle(PageLoad.Page), (route) =>
    route.fulfill({ contentType: 'text/css', body: css }),
  )
  await shellOptions(page, code, '{ present: presenters.present }')
}

export async function touchConsumer(page: Page, mode?: ShellModeValue) {
  const { code } = await consumer(Consumer.Touch)
  await shellOptions(page, code, '{ present: presenters.present }', mode)
}
