import { expect, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import wabt from 'wabt'
import { screen, submit } from './console'
import { current } from './workspace'

export async function raw(page: Page, keyboard = page) {
  const source = readFileSync(new URL('./raw.wat', import.meta.url), 'utf8')
  const module = (await wabt()).parseWat('raw.wat', source)
  try {
    const owner = await current(page)
    await owner.evaluate(
      (s, bytes) =>
        s.runtime.filesystem.writeFile('/home/user/raw', new Uint8Array(bytes), { mode: 0o755 }),
      Array.from(module.toBinary({}).buffer),
    )
  } finally {
    module.destroy()
  }
  await submit(keyboard, './raw')
  await expect.poll(() => screen(keyboard)).toMatch(/RAW\nsize \d+x\d+$/)
}
