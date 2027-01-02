import { expect, type Page } from '@playwright/test'
import { ShellMode } from '../../src/shell-mode'
import { closeButton } from './desktop-controls'
import { current, open, screen } from './workspace'

export { screen }

/** The last row of an unwrapped Bash prompt. */
export async function promptLine(page: Page) {
  return (await screen(page)).split('\n').at(-1)
}

/** Boots Console mode: `/dev/console` fills the stage and shows the boot banner. */
export async function start(page: Page) {
  await open(page, '/', ShellMode.Console)
  await expect.poll(() => screen(page)).toContain('Welcome to Waffle OS')
  await expect.poll(() => screen(page)).toMatch(/~ ❯$/)
}

/** Closes the first Wayland window from its titlebar and waits for the shell prompt. */
export async function closeWaylandWindow(page: Page): Promise<void> {
  await closeButton(page.locator('.wayland-window').first()).click()
  await expect(page.locator('.wayland-window')).toHaveCount(0)
  await expect.poll(() => screen(page)).toMatch(/~ ❯$/)
}

/**
 * Rendering steps `rendered` waits through. The shell's own `ResizeObserver` (the stage) queues
 * window geometry for the next frame, so a stage resize without a window resize (a confirm bar
 * appearing) reaches a terminal one rendering step after the stage changed.
 */
const LAYOUT_SETTLE_STEPS = 2

/**
 * Waits until the page has rendered its current layout, so every terminal has fitted its grid
 * and resized its PTY. Ghostty fits from a `ResizeObserver` callback, and observers report in
 * creation order within one rendering step, so a new observer's first report comes after those
 * fits. The next step's observer is created from a frame callback queued after the shell's
 * geometry write, so it reports after that write's fits too. A click can resize a window at once
 * while the fit waits for the next rendering step; keys typed in between race the resize, and
 * when the shell's SIGWINCH lands just after Enter, readline (as on Linux) redraws the accepted
 * line before the command prints its output. A hidden document renders nothing (Ghostty's
 * observer waits too), so there is nothing to wait for.
 */
export async function rendered(page: Page): Promise<void> {
  await page.evaluate(
    (steps) =>
      new Promise<void>((resolve) => {
        if (document.hidden) {
          resolve()
          return
        }
        const step = (left: number) => {
          const observer = new ResizeObserver(() => {
            observer.disconnect()
            if (left <= 1) resolve()
            else requestAnimationFrame(() => step(left - 1))
          })
          observer.observe(document.documentElement)
        }
        step(steps)
      }),
    LAYOUT_SETTLE_STEPS,
  )
}

export async function submit(page: Page, line: string) {
  await rendered(page)
  await page.keyboard.type(line)
  await page.keyboard.press('Enter')
}

export async function command(page: Page, line: string, output = '') {
  await submit(page, line)
  const ending = [line, output].filter(Boolean).join('\n') + '\n\n~ ❯'
  const result = new RegExp('~ [❯✗] ' + RegExp.escape(ending))
  await expect.poll(() => screen(page), { timeout: 120_000 }).toMatch(result)
}

/** The PID of the shell in front. */
export async function shellPid(page: Page) {
  await submit(page, 'echo shell=$$')
  const pid = async () => (await screen(page)).match(/\nshell=(\d+)\n\n~ ❯$/)?.[1]
  await expect.poll(pid).toBeDefined()
  return (await pid())!
}

export async function runShellCapture(
  page: Page,
  shellCmd: string,
  tag = `cap-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
): Promise<{
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}> {
  const outPath = `/tmp/${tag}.out`
  const errPath = `/tmp/${tag}.err`
  const donePath = `/tmp/${tag}.rc`
  await submit(page, `{ ${shellCmd}; } >${outPath} 2>${errPath}; echo $? >${donePath}`)
  const owner = await current(page)
  await expect
    .poll(
      () =>
        owner.evaluate(async (s, path) => {
          const text = await s.runtime.filesystem.readText(path).catch(() => undefined)
          return text !== undefined && /^\d+\r?\n$/.test(text)
        }, donePath),
      { timeout: 120_000 },
    )
    .toBe(true)
  const result = await owner.evaluate(
    async (s, paths) => {
      const fs = s.runtime.filesystem
      const [rc, stdout, stderr] = await Promise.all([
        fs.readText(paths.donePath),
        fs.readText(paths.outPath),
        fs.readText(paths.errPath),
      ])
      const trimmed = (rc ?? '').trim()
      if (!/^\d+$/.test(trimmed)) {
        throw new Error(`Invalid exit status file contents: ${JSON.stringify(rc)}`)
      }
      return {
        code: Number(trimmed),
        stdout: stdout ?? '',
        stderr: stderr ?? '',
      }
    },
    { outPath, errPath, donePath },
  )
  await expect.poll(() => screen(page)).toMatch(/~ ❯$/)
  return result
}

export async function paste(page: Page, value: string) {
  await page.evaluate((text) => {
    const data = new DataTransfer()
    data.setData('text/plain', text)
    const event = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: data })
    document.activeElement!.dispatchEvent(event)
  }, value)
}

// Exec of an uninstalled program waits for its install to commit, which takes a while under load.
async function running(owner: Awaited<ReturnType<typeof current>>, name: string) {
  return owner.evaluate(async (s, program) => {
    const fs = s.runtime.filesystem
    const decoder = new TextDecoder()
    const names: string[] = []
    const root = await fs.root('/proc')
    try {
      for await (const entries of root.readdir('.')) {
        names.push(...entries.map((entry) => decoder.decode(entry.name)))
      }
    } finally {
      await root.close()
    }
    const line = new RegExp(`^Name:\\s+${program}$`, 'm')
    for (const pid of names) {
      if (!/^\d+$/.test(pid)) continue
      const status = await fs.readText(`/proc/${pid}/status`).catch(() => '')
      if (status && line.test(status)) return true
    }
    return false
  }, name)
}

/** Waits until a process named `name` runs, after any on-demand install of its program. */
export async function launched(page: Page, name: string) {
  const owner = await current(page)
  await expect.poll(() => running(owner, name), { timeout: 120_000 }).toBe(true)
}

export async function cat(page: Page) {
  await submit(page, 'cat')
  await expect.poll(() => screen(page)).toMatch(/~ [❯✗] cat$/)
  await launched(page, 'cat')
}

export async function installBinary(page: Page, path: string, bytes: Uint8Array): Promise<void> {
  const session = await current(page)
  await session.evaluate(
    (s, args) => s.runtime.filesystem.writeFile(args.path, args.bytes, { mode: 0o755 }),
    // Use Playwright's typed-array transport even when readFile returned a Node Buffer.
    { path, bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) },
  )
}

export async function sampleCanvasPixel(
  page: Page,
  selector: string,
  x: number,
  y: number,
): Promise<number[]> {
  return page.evaluate(
    ({ sel, px, py }) => {
      const canvas = document.querySelector<HTMLCanvasElement>(sel)
      if (!canvas || canvas.width === 0 || canvas.height === 0) return [0, 0, 0, 0]
      const probe = document.createElement('canvas')
      probe.width = canvas.width
      probe.height = canvas.height
      const ctx = probe.getContext('2d')!
      ctx.drawImage(canvas, 0, 0)
      return Array.from(ctx.getImageData(px, py, 1, 1).data)
    },
    { sel: selector, px: x, py: y },
  )
}
