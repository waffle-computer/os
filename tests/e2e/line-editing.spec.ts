import { expect, type Page } from '@playwright/test'
import { command, promptRows, rendered, screen, start, submit } from './console'
import { watchOutput } from './terminal-output'
import { closeSession, current, test } from './workspace'

const line = (page: Page, text: string) =>
  expect.poll(() => promptRows(page)).toEqual(['~', `❯ ${text}`])

test('moving along a line sends cursor moves instead of redrawing it', async ({ page }) => {
  await start(page)
  await using output = await watchOutput(page)
  await page.keyboard.type('echo word')
  await page.keyboard.press('Home')
  await page.keyboard.type('X')
  await line(page, 'Xecho word')

  await output.take()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.type('Y')
  await line(page, 'XeYcho word')
  const moved = await output.take()
  expect(moved).toContain('\x1b[C')
  expect(moved).not.toContain('\r')

  await page.keyboard.press('End')
  await page.keyboard.type('Z')
  await line(page, 'XeYcho wordZ')
  expect(await output.take()).not.toContain('\r')
})

for (const keypad of ['off', 'on']) {
  test(`editing keys work with enable-keypad ${keypad}`, async ({ page }) => {
    await start(page)
    await using output = await watchOutput(page)
    await submit(page, `bind 'set enable-keypad ${keypad}'; echo kept`)
    await expect.poll(() => screen(page)).toMatch(/\nkept\n~\n❯$/)
    expect((await output.take()).includes('\x1b[?1h')).toBe(keypad === 'on')

    await page.keyboard.type('abcd')
    await page.keyboard.press('Home')
    await page.keyboard.press('Delete')
    await page.keyboard.press('ArrowRight')
    await page.keyboard.type('-')
    await line(page, 'b-cd')
    await page.keyboard.press('End')
    await page.keyboard.press('ArrowLeft')
    await page.keyboard.press('Backspace')
    await line(page, 'b-d')
    await page.keyboard.press('End')
    await page.keyboard.press('Control+u')
    await page.keyboard.press('ArrowUp')
    await line(page, `bind 'set enable-keypad ${keypad}'; echo kept`)
    await page.keyboard.press('ArrowDown')
    await page.keyboard.type('echo k')
    await line(page, 'echo k')
  })
}

test('a long line fills the last column before it wraps, and stays editable', async ({ page }) => {
  await start(page)
  await rendered(page)
  const owner = await current(page)
  const columns = await owner.evaluate((session) => session.geometry.cols)
  const digits = '0123456789'.repeat(Math.ceil((columns * 2) / 10))
  const rows = (text: string) =>
    (`❯ ${text}`.match(new RegExp(`.{1,${columns}}`, 'g')) ?? []).join('\n')
  const shown = (text: string) =>
    expect
      .poll(async () => {
        const all = await screen(page)
        return all.slice(all.lastIndexOf('~\n❯ '))
      })
      .toBe('~\n' + rows(text))

  await page.keyboard.type(`echo ${digits}`)
  await shown(`echo ${digits}`)
  await page.keyboard.press('Home')
  for (let index = 0; index < 'echo '.length; index += 1) await page.keyboard.press('ArrowRight')
  await page.keyboard.type('AB')
  await shown(`echo AB${digits}`)
  await page.keyboard.press('Backspace')
  await page.keyboard.press('Delete')
  await shown(`echo A${digits.slice(1)}`)
  await page.keyboard.press('Enter')
  await expect
    .poll(async () => (await screen(page)).replaceAll('\n', ''))
    .toContain(`echo A${digits.slice(1)}A${digits.slice(1)}~❯`)
})

async function resizeBothWays(page: Page) {
  const { width, height } = page.viewportSize()!
  await page.setViewportSize({ width: width - 200, height: height - 100 })
  await rendered(page)
  await page.setViewportSize({ width, height })
  await rendered(page)
}

test('Ctrl+L and a resize keep the line being edited', async ({ page }) => {
  await start(page)
  await page.keyboard.type('echo middle')
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('Control+l')
  await expect.poll(() => screen(page)).toBe('~\n❯ echo middle')

  const { width, height } = page.viewportSize()!
  await page.setViewportSize({ width: Math.round(width / 2), height })
  await rendered(page)
  await page.keyboard.type('-')
  await line(page, 'echo middl-e')
  await page.keyboard.press('Enter')
  await expect.poll(() => screen(page)).toMatch(/\nmiddl-e\n~\n❯$/)
})

test('a resize at the prompt keeps what a background job printed', async ({ page }) => {
  await start(page)
  await submit(page, '(until [ -e /tmp/go ]; do ls >/dev/null; done; echo one; echo two) &')
  await page.keyboard.type('kept')
  await line(page, 'kept')
  const session = await current(page)
  await session.evaluate((s) => s.runtime.filesystem.writeFile('/tmp/go', ''))
  await expect.poll(() => screen(page)).toMatch(/one\ntwo/)
  await resizeBothWays(page)
  await page.keyboard.type('!')
  await expect.poll(() => screen(page)).toMatch(/one\ntwo\n(.*\n)*.*kept!$/)
})

test('a resize keeps a typed command when a startup file replaces PROMPT_COMMAND', async ({
  page,
}) => {
  await start(page)
  await submit(page, "echo 'PROMPT_COMMAND=(true)' >~/.bashrc")
  // The terminal forgets what the first shell told it, so only the new shell's startup counts.
  await submit(page, String.raw`printf '\ec'; exec bash -l`)
  await expect.poll(() => screen(page)).toBe('~\n❯')
  await submit(page, 'for i in 1; do')
  await expect.poll(() => screen(page)).toMatch(/\n> ?$/)
  await page.keyboard.type('echo second')
  await resizeBothWays(page)
  await page.keyboard.type('$i')
  await expect.poll(() => screen(page)).toBe('~\n❯ for i in 1; do\n> echo second$i')
})

test('text before the prompt, such as a Python environment, stays on its line', async ({
  page,
}) => {
  await start(page)
  await submit(page, 'PS1="(env) $PS1"')
  const prompt = async () => (await screen(page)).split('\n').slice(1).join('\n')
  await expect.poll(prompt).toMatch(/\n\(env\) ~\n❯$/)
  await page.keyboard.type('echo one')
  await resizeBothWays(page)
  await page.keyboard.press('Control+r')
  await page.keyboard.type('PS')
  await expect.poll(prompt).toContain("(reverse-i-search)`PS'")
  await page.keyboard.press('Control+g')
  await page.keyboard.type('!')
  await expect.poll(prompt).toMatch(/PS1="\(env\) \$PS1"\n\(env\) ~\n❯ echo one!$/)
})

test('a resize keeps every line of the command being typed', async ({ page }) => {
  await start(page)
  await submit(page, 'for i in 1; do')
  await expect.poll(() => screen(page)).toMatch(/\n> ?$/)
  await submit(page, 'echo first$i')
  await expect.poll(() => screen(page)).toMatch(/first\$i\n> ?$/)
  await page.keyboard.type('echo second')
  const typed = '~\n❯ for i in 1; do\n> echo first$i\n> echo second'
  await expect.poll(() => screen(page)).toContain(typed)
  await resizeBothWays(page)
  await page.keyboard.type('$i')
  await expect.poll(() => screen(page)).toContain(`${typed}$i`)
})

test('a login shell that runs one command adds nothing to its captured output', async ({
  page,
}) => {
  await start(page)
  await command(page, "bash -lic 'echo captured' >/tmp/out 2>&1")
  const session = await current(page)
  const captured = await session.evaluate(async (s) =>
    new TextDecoder().decode(await s.runtime.filesystem.readFile('/tmp/out')),
  )
  expect(captured).toContain('captured\n')
  expect(captured).not.toContain('\x1b')
})

for (const mode of ['emacs', 'vi']) {
  test(`keys bash has no use for type nothing in ${mode} mode`, async ({ page }) => {
    await start(page)
    await command(page, `set -o ${mode}`)
    await page.keyboard.type('a')
    for (const modifier of ['Shift', 'Control', 'Alt', 'Meta']) {
      await page.keyboard.press(`${modifier}+ArrowUp`)
      await page.keyboard.press(`${modifier}+ArrowDown`)
    }
    for (const key of ['Shift+Home', 'Shift+End', 'F5', 'F12']) await page.keyboard.press(key)
    await page.keyboard.type('b')
    await line(page, 'ab')
    await page.keyboard.press('ArrowLeft')
    await page.keyboard.type('c')
    await line(page, 'acb')
    await page.keyboard.press('ArrowUp')
    await line(page, `set -o ${mode}`)
  })
}

async function modifiedEnter(page: Page, mode: string, apple: boolean) {
  await command(page, `set -o ${mode}`)
  for (const [index, modifier] of ['Shift', 'Control', 'Alt', 'Meta'].entries()) {
    let reply = `run${index}`
    await page.keyboard.type(`echo ${reply}`)
    await page.keyboard.press(`${modifier}+Enter`)
    if (apple && modifier === 'Meta') {
      // Ghostty reserves Command+Enter on Apple keyboards. The same line stays editable.
      await line(page, `echo ${reply}`)
      await page.keyboard.type('kept')
      reply += 'kept'
      await line(page, `echo ${reply}`)
      await page.keyboard.press('Enter')
    }
    await expect.poll(() => screen(page)).toMatch(new RegExp(`echo ${reply}\\n${reply}\\n~\\n❯$`))
  }
  const replies = (await screen(page)).split('\n').filter((row) => row.startsWith('run3'))
  expect(replies).toEqual([apple ? 'run3kept' : 'run3'])
}

for (const mode of ['emacs', 'vi']) {
  test(`Enter held with a modifier runs the line in ${mode} mode`, async ({ page }) => {
    test.setTimeout(180_000)
    await start(page)
    const apple = await page.evaluate(() =>
      /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent),
    )
    await modifiedEnter(page, mode, apple)
    await closeSession(page)

    await page.addInitScript(
      (value) => Object.defineProperty(navigator, 'platform', { configurable: true, value }),
      apple ? 'Linux x86_64' : 'MacIntel',
    )
    await start(page)
    await modifiedEnter(page, mode, !apple)
  })
}

test('Command and Option edit the line on a Mac', async ({ page }) => {
  await page.addInitScript(() =>
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' }),
  )
  await start(page)
  await page.keyboard.type('one two')
  await page.keyboard.press('Meta+ArrowLeft')
  await page.keyboard.type('A')
  await line(page, 'Aone two')
  await page.keyboard.press('Meta+ArrowRight')
  await page.keyboard.type('B')
  await line(page, 'Aone twoB')
  await page.keyboard.press('Alt+ArrowLeft')
  await page.keyboard.type('C')
  await line(page, 'Aone CtwoB')
  await page.keyboard.press('Meta+Backspace')
  await line(page, 'twoB')
  await page.keyboard.press('Meta+j')
  await page.keyboard.type('D')
  await line(page, 'DtwoB')
})

test('Command+Up and Command+Down jump between prompts on a Mac', async ({ page }) => {
  await page.addInitScript(() =>
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' }),
  )
  await start(page)
  for (const name of ['first', 'second']) {
    await submit(page, `for i in {1..60}; do echo ${name}$i; done`)
    await expect.poll(() => screen(page)).toMatch(new RegExp(`\\n${name}60\\n~\\n❯$`))
  }
  await page.keyboard.type('kept')
  const top = async () => (await screen(page)).split('\n').slice(0, 2).join('\n')

  await page.keyboard.press('Meta+ArrowUp')
  await expect.poll(top).toContain('echo second$i')
  await page.keyboard.press('Meta+ArrowUp')
  await expect.poll(top).toContain('echo first$i')
  await page.keyboard.press('Meta+ArrowDown')
  await expect.poll(top).toContain('echo second$i')

  await page.keyboard.type('!')
  await line(page, 'kept!')
})

test('Shift+Enter runs the line from vi command mode', async ({ page }) => {
  await start(page)
  // Readline waits after Escape in case a longer key follows, so leave insert mode with Ctrl+X.
  await command(page, `set -o vi; bind '"\\C-x": vi-movement-mode'`)
  await page.keyboard.type('echo word')
  await page.keyboard.press('Control+x')
  await page.keyboard.type('0x')
  await expect.poll(() => screen(page)).toMatch(/~\n❯ cho word$/)
  await page.keyboard.press('Shift+Enter')
  await expect.poll(() => screen(page)).toMatch(/cho: command not found\n~\n❯$/)
})

for (const mode of ['emacs', 'vi']) {
  test(`a user's inputrc binds its own keys after the default in ${mode} mode`, async ({
    page,
  }) => {
    await start(page)
    const inputrc = `set editing-mode ${mode}\\n$include /etc/inputrc\\n"\\\\C-x": "bound"\\n`
    await command(page, `printf '${inputrc}' > ~/.inputrc`)
    await submit(page, "PS1='nested> ' bash")
    await expect.poll(() => screen(page)).toMatch(/\nnested>$/)
    await page.keyboard.press('Control+x')
    await expect.poll(() => screen(page)).toMatch(/\nnested> bound$/)
  })
}

test('a program still receives Shift+Enter as its own key', async ({ page }) => {
  await start(page)
  // Bash hands over a line-buffered terminal before `echo` prints, so no key is read too early.
  await submit(page, 'echo started; cat -v')
  await expect.poll(() => screen(page)).toMatch(/\nstarted$/)
  await page.keyboard.press('Shift+Enter')
  await page.keyboard.press('Enter')
  await expect.poll(() => screen(page)).toMatch(/\n\^\[\[27;2;13~\n\^\[\[27;2;13~$/)
  await page.keyboard.press('Control+d')
})
