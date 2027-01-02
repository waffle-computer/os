import { expect } from '@playwright/test'
import { command, rendered, screen, start, submit } from './console'
import { current, test } from './workspace'

test('a late repository update leaves the edit, caret and exit status alone', async ({ page }) => {
  await start(page)
  const session = await current(page)
  const gate = await session.evaluateHandle(async (s) => {
    const fs = s.runtime.filesystem
    const dir = '/home/user/orchard'
    await fs.mkdirp(dir + '/.git/refs/heads')
    await fs.writeFile(dir + '/.git/config', '[core]\nrepositoryformatversion = 0\n')
    await fs.writeFile(dir + '/.git/HEAD', 'ref: refs/heads/apples\n')
    await fs.writeFile(dir + '/.git/MERGE_HEAD', 'merge')
    await fs.writeFile(dir + '/pyproject.toml', '[project]\n')
    const resume = Promise.withResolvers<void>()
    const services = Reflect.get(s, 'services')
    const prompt = services.prompt
    const original = prompt.render
    prompt.render = (request: { update(text: string): void }) => {
      original({
        ...request,
        update: (text: string) => void resume.promise.then(() => request.update(text)),
      })
    }
    return () => {
      prompt.render = original
      resume.resolve()
    }
  })
  await submit(page, 'cd orchard && false')
  await expect.poll(() => screen(page)).toMatch(/~\/orchard ✗$/)
  await page.keyboard.type('echo $? appes')
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('ArrowLeft')
  const { width, height } = page.viewportSize()!
  await page.setViewportSize({ width: width - 100, height })
  await rendered(page)
  await expect.poll(() => screen(page)).toMatch(/~\/orchard ✗ echo \$\? appes$/)
  await gate.evaluate((release) => release())
  await expect.poll(() => screen(page)).toContain('orchard apples ? ✗ echo $? appes')
  await page.keyboard.type('l')
  await expect.poll(() => screen(page)).toMatch(/✗ echo \$\? apples$/)
  await page.keyboard.press('Enter')
  await expect.poll(() => screen(page)).toContain('orchard apples ? ✗ echo $? apples\n1 apples\n')
  await expect.poll(() => screen(page)).toMatch(/orchard apples \? ❯$/)
  await page.keyboard.type('cat pypr')
  await page.keyboard.press('Tab')
  await expect.poll(() => screen(page)).toMatch(/orchard apples \? ❯ cat pyproject\.toml$/)
  await page.keyboard.press('Control+c')
  await expect.poll(() => screen(page)).toContain('orchard apples ? ❯ cat pyproject.toml ^C')
  await submit(page, 'cd')
  await expect.poll(() => screen(page)).toMatch(/~ ❯$/)
})

test('directory and branch names stay literal in the prompt', async ({ page }) => {
  await start(page)
  const session = await current(page)
  const folder = '$(touch BAD)-`touch ALSO_BAD`'
  await session.evaluate(async (s, name) => {
    const fs = s.runtime.filesystem
    const dir = '/home/user/' + name
    await fs.mkdirp(dir + '/.git/refs/heads')
    await fs.writeFile(dir + '/.git/config', '[core]\nrepositoryformatversion = 0\n')
    await fs.writeFile(dir + '/.git/HEAD', 'ref: refs/heads/$(touch${IFS}BRANCH)\n')
  }, folder)
  await submit(page, "cd '" + folder + "'")
  await expect.poll(() => screen(page)).toContain(folder + ' $(touch${IFS}BRANCH) ❯')
  await submit(page, 'printf "kept-%s\\n" yes')
  await expect.poll(() => screen(page)).toContain('\nkept-yes\n')
  await submit(page, 'echo *')
  await expect.poll(() => screen(page)).toContain('\n*\n')
})

test('nested shells, exec and independent startup overrides', async ({ page }) => {
  await start(page)
  await submit(page, 'bash')
  await expect.poll(() => screen(page)).toMatch(/❯ bash\n\n~ ❯$/)
  await command(page, 'echo nested=$SHLVL', 'nested=2')
  await submit(page, 'exec bash')
  await expect.poll(() => screen(page)).toMatch(/❯ exec bash\n\n~ ❯$/)
  await command(page, 'echo replaced=$SHLVL', 'replaced=2')
  await submit(page, "echo 'PS1=mine' >~/.bashrc; exec bash -l")
  await expect.poll(() => screen(page)).toMatch(/\nmine$/)
  await submit(page, `echo "PROMPT_COMMAND='echo user-hook'" >~/.bashrc; exec bash -l`)
  await expect.poll(() => screen(page)).toMatch(/\nuser-hook\n~ ❯$/)
  await submit(page, "echo 'PS0=mine-' >~/.bashrc; exec bash -l")
  await expect.poll(() => screen(page)).toMatch(/exec bash -l\n\n~ ❯$/)
  await submit(page, 'echo ran')
  await expect.poll(() => screen(page)).toMatch(/mine-ran\n\n~ ❯$/)
})

test('the prompt keeps the last exit status across blank lines and shortens deep paths', async ({
  page,
}) => {
  await start(page)
  await submit(page, 'false')
  await expect.poll(() => screen(page)).toMatch(/~ ❯ false\n\n~ ✗$/)
  await page.keyboard.press('Enter')
  await expect.poll(() => screen(page)).toMatch(/~ ✗\n\n~ ✗$/)
  await command(page, 'echo $?', '1')
  await submit(page, 'mkdir -p a/b/c && cd a/b')
  await expect.poll(() => screen(page)).toMatch(/\n\n…\/a\/b ❯$/)
  await submit(page, 'cd c')
  await expect.poll(() => screen(page)).toMatch(/\n\n…\/b\/c ❯$/)
})

test('control bytes in a folder stay visible text on the editable line', async ({ page }) => {
  await start(page)
  const name = 'bad\x1b[2J\x07\nend'
  const session = await current(page)
  await session.evaluate((s, folder) => s.runtime.filesystem.mkdirp('/home/user/a/' + folder), name)
  await submit(page, String.raw`cd a/$'bad\e[2J\a\nend'`)
  await expect.poll(() => screen(page)).toMatch(/…\/a\/bad\^\[\[2J\^G\^Jend ❯$/)
  expect(await screen(page)).toContain('Welcome to Waffle OS')
  await submit(page, 'echo kept')
  await expect.poll(() => screen(page)).toContain('\nkept\n')
})
