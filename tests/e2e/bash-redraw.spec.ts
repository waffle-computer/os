import { expect, type Page } from '@playwright/test'
import { orchard } from './bash-repository'
import { screen, start, submit } from './console'
import { current, test } from './workspace'

async function repository(page: Page) {
  await start(page)
  const session = await current(page)
  await session.evaluate(orchard)
  await submit(page, 'cd orchard')
  await expect.poll(() => screen(page)).toMatch(/orchard apples \? ❯$/)
}

async function recall(page: Page) {
  await repository(page)
  await submit(page, 'echo first')
  await submit(page, 'echo "one')
  await submit(page, 'two"')
  await expect.poll(() => screen(page)).toMatch(/\none\ntwo\n\norchard apples \? ❯$/)
  await page.keyboard.press('ArrowUp')
  await expect.poll(() => screen(page)).toMatch(/echo "one\ntwo"$/)
}

test('Up past multiline history leaves the earlier command editable', async ({ page }) => {
  await recall(page)
  await page.keyboard.press('ArrowUp')
  await expect.poll(() => screen(page)).toMatch(/(?:~\/orchard|orchard apples \?) ❯ echo first$/)
  await page.keyboard.press('Enter')
  await expect.poll(() => screen(page)).toMatch(/echo first\nfirst\n\norchard apples \? ❯$/)
})

test('inserting at the start of multiline history edits the command, never the branch', async ({
  page,
}) => {
  await recall(page)
  await page.keyboard.press('Control+a')
  await page.keyboard.type('X')
  await expect
    .poll(() => screen(page))
    .toMatch(/(?:~\/orchard|orchard apples \?) ❯ Xecho "one\ntwo"$/)
  await page.keyboard.press('Backspace')
  await page.keyboard.press('Enter')
  await expect.poll(() => screen(page)).toMatch(/two"\none\ntwo\n\norchard apples \? ❯$/)
})

test('listing completions redraws the same Git prompt and keeps the partial command', async ({
  page,
}) => {
  await repository(page)
  await page.keyboard.type('cd sr')
  for (let i = 0; i < 3; i++) await page.keyboard.press('Tab')
  await expect.poll(() => screen(page)).toMatch(/src1\/\s+src2\/\s+orchard apples \? ❯ cd src$/)
  await submit(page, '1')
  await expect.poll(() => screen(page)).toMatch(/orchard\/src1 apples \? ❯$/)
})

test('exported prompts work in nested Bash, with a virtualenv prefix and after deactivation', async ({
  page,
}) => {
  await start(page)
  await submit(page, 'export PS1; bash')
  await expect.poll(() => screen(page)).toMatch(/export PS1; bash\n\n~ ❯$/)
  await submit(page, 'false')
  await expect.poll(() => screen(page)).toMatch(/~ ✗$/)
  await submit(page, 'saved=$PS1; export PS1="(env) $PS1"; bash')
  await expect.poll(() => screen(page)).toMatch(/\n\(env\) ~ ❯$/)
  await submit(page, 'exit')
  await expect.poll(() => screen(page)).toMatch(/\nexit\n\n\(env\) ~ ❯$/)
  await submit(page, 'export PS1=$saved; bash')
  await expect.poll(() => screen(page)).toMatch(/\n\n~ ❯$/)
})

test('an inherited prompt stays readable when bash --norc skips the startup files', async ({
  page,
}) => {
  await start(page)
  await submit(page, 'export PS1; bash --norc')
  await expect.poll(() => screen(page)).toMatch(/bash --norc\n~ ❯$/)
  await submit(page, 'cd /tmp')
  await expect.poll(() => screen(page)).toMatch(/\n\/tmp ❯$/)
})
