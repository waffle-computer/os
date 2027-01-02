import { expect, type Page } from '@playwright/test'
import type { View } from '../../src/terminal/terminal'
import { ShellMode } from '../../src/shell-mode'
import { command, rendered, shellPid, submit } from './console'
import { observation, observeFrames } from './console-frames'
import { holdMirror, recoverGap } from './mirror-gate'
import { navigate } from './navigation'
import { screenshotCanvas } from './screenshot'
import { watchOutput } from './terminal-output'
import {
  current,
  mirrorReady,
  open,
  screen,
  shellUrl,
  test,
  visibleLines,
  withPersistentContext,
  WorkspaceProfile,
} from './workspace'

const Scenario = { Late: 'late join', Lag: 'lost history' } as const
type Scenario = (typeof Scenario)[keyof typeof Scenario]
const Program = { Btop: 'btop', Bash: 'Bash' } as const
type Program = (typeof Program)[keyof typeof Program]
const VIEWPORT = { width: 1432, height: 811 }
const DEFAULT_BACKGROUND = [17, 19, 26]
const BLACK = [0, 0, 0]
const CHANNEL_TOLERANCE = 2
const INPUT = '❯ '
const PROMPT = '~\n' + INPUT.trimEnd()
const SCRIPT = '/tmp/full-screen.sh'
// Default retained byte history before and after the first viewer.
const CAPACITY = { [Scenario.Late]: 64 * 1024, [Scenario.Lag]: 1024 * 1024 }

// As in btop, erase with black selected before leaving the alternate screen.
// Each guest read gates the next action without relying on update times.
const FULL_SCREEN = String.raw`printf '\e[?1049h\e[?25l\e[?1002h\e[?1015h\e[?1006h'
read -rsn1 -p $'\e[HACTIVE' key
read -rsn1 -p $'\e[HMOVING' key
printf '%*s\n' "$1" ''
read -rsn1 -p $'\e[2J\e[0;0fJOINED' key
[[ $key == m ]] || exit 1
read -rsn1 -p $'\e[HMENU\e[K' key
printf '\e[0m\e[38;2;204;204;204m\e[48;2;0;0;0m\e[2J\e[0;0f'
read -rsn1 -p REFRESHED key
[[ $key == q ]] || exit 1
printf '\e[?1002l\e[?1015l\e[?1006l\e[2J\e[0;0f\e[0m\e[38;2;204;204;204m\e[48;2;0;0;0m\e[?1049l\e[?25h'
`

// Escape can leave the bottom of the banner and the top of Options on the dashboard.
// Require the banner body, Help and Quit together. A partial transition is neither state.
const MENU_PARTS = [/██████╗ ████████╗/, /├─┤├┤ │  ├─┘|╠═╣╠╣ ║  ╠═╝/, /└─┘└└─┘ ┴ ┴|╚═╝╚╚═╝ ╩ ╩/]
const menuOpen = (text: string) => MENU_PARTS.every((part) => part.test(text))
const dashboard = (text: string) =>
  !MENU_PARTS.some((part) => part.test(text)) &&
  text.includes('¹cpu') &&
  text.includes('⁴proc') &&
  /Pid: +Program: +Command:/.test(text) &&
  /│\s+\d+\s+btop\s+btop\b/.test(text)
const frame = (page: Page, text: string) =>
  expect.poll(() => screen(page), { timeout: 60_000 }).toBe(text)
const running = (page: Page) => expect.poll(async () => dashboard(await screen(page))).toBe(true)

async function launch(leader: Page, program: Program, scenario: Scenario) {
  if (program === Program.Btop) {
    await submit(leader, 'btop')
    return running(leader)
  }
  await using owner = await current(leader)
  await owner.evaluate((s, file) => s.runtime.filesystem.writeFile(file.path, file.text), {
    path: SCRIPT,
    text: FULL_SCREEN,
  })
  await submit(leader, 'bash ' + SCRIPT + ' ' + CAPACITY[scenario])
  await frame(leader, 'ACTIVE')
}

async function openMenu(page: Page) {
  await running(page)
  await page.keyboard.press('m')
  await expect.poll(async () => menuOpen(await screen(page))).toBe(true)
}

async function redraw(page: Page) {
  await openMenu(page)
  await page.keyboard.press('Escape')
  await running(page)
}

async function fill(
  leader: Page,
  program: Program,
  scenario: Scenario,
  count: () => Promise<number>,
) {
  const start = await count()
  if (program === Program.Bash) {
    await leader.keyboard.press('Escape')
    await frame(leader, 'JOINED')
  }
  let delta = (await count()) - start
  while (delta <= CAPACITY[scenario] && program === Program.Btop) {
    await redraw(leader)
    delta = (await count()) - start
  }
  expect(delta).toBeGreaterThan(CAPACITY[scenario])
  return delta
}

async function attach(leader: Page) {
  const page = await leader.context().newPage()
  await page.addInitScript(observeFrames)
  await navigate(page, shellUrl('/', ShellMode.Console))
  await mirrorReady(page)
  expect((await observation(page)).completed).toBe(1)
  return page
}

async function join(
  leader: Page,
  program: Program,
  scenario: Scenario,
  count: () => Promise<number>,
) {
  if (scenario === Scenario.Late) {
    if (program === Program.Bash) {
      await leader.keyboard.press('m')
      await frame(leader, 'MOVING')
    }
    const produced = await fill(leader, program, scenario, count)
    return { other: await attach(leader), produced, heldEnd: 0 }
  }
  const other = await attach(leader)
  if (program === Program.Btop) await running(other)
  else await frame(other, 'ACTIVE')
  await using lag = await holdMirror(other, { lag: true })
  try {
    if (program === Program.Btop) await openMenu(leader)
    else {
      await leader.keyboard.press('m')
      await frame(leader, 'MOVING')
    }
    const heldEnd = await lag.evaluate((gate) => gate.held())
    if (program === Program.Btop) {
      await leader.keyboard.press('Escape')
      await running(leader)
    }
    const produced = await fill(leader, program, scenario, count)
    await recoverGap(other, lag, program === Program.Bash ? leader : undefined)
    return { other, produced, heldEnd }
  } finally {
    await lag.evaluate((gate) => gate.restore())
  }
}

function sampleRows(
  image: OffscreenCanvasRenderingContext2D,
  { rows, height }: { rows: number[]; height: number },
) {
  const box = document.querySelector('#terminal .ghostty-webgpu-canvas')!.getBoundingClientRect()
  const samples = []
  for (const row of rows) {
    const y = box.top + ((row + 0.5) * box.height) / height
    for (const fraction of [0.15, 0.5, 0.85]) {
      const x = box.left + fraction * box.width
      const rgb = Array.from(
        image.getImageData(Math.floor(x), Math.floor(y), 1, 1).data.slice(0, 3),
      )
      samples.push({ row, fraction, rgb })
    }
  }
  return samples
}

async function expectBackground(
  page: Page,
  stage: string,
  color: readonly number[],
  dashboard = false,
) {
  await rendered(page)
  const lines = await visibleLines(page)
  const first = lines.findLastIndex((line) => line.trimEnd().length > 0) + 1
  const rows = Array.from(lines.keys()).filter((row) =>
    dashboard ? /^│ +│$/.test(lines[row]!.trimEnd()) : row >= first,
  )
  expect(first).toBeGreaterThan(0)
  expect(rows.length).toBeGreaterThan(0)
  await using shot = await screenshotCanvas(page)
  const samples = await shot.evaluate(sampleRows, { rows, height: lines.length })
  const wrong = samples.filter(({ rgb }) =>
    rgb.some((channel, i) => Math.abs(channel - color[i]!) > CHANNEL_TOLERANCE),
  )
  expect.soft(wrong, stage).toEqual([])
}

async function primary(page: Page, stage: string, marker: string) {
  await expect.poll(() => screen(page)).toMatch(/~\n❯$/)
  const text = await screen(page)
  expect
    .soft(
      text.split('\n').filter((line) => line === marker),
      stage,
    )
    .toEqual([marker])
  await expectBackground(page, stage, DEFAULT_BACKGROUND)
}

/** Session.geometry is the proposed fit. The public Console view reports the live parser. */
async function live(page: Page) {
  await using owner = await current(page)
  return await owner.evaluate((s) => {
    const { columns, rows, cursor } = (s.output as View).geometry()
    const { x, y, visible } = cursor
    return { cols: columns, rows, cursor: { x, y, visible } }
  })
}

async function sameScreen(leader: Page, other: Page, cols: number, rows: number) {
  const prompt = (await screen(leader)).split('\n').length - 1
  await expect
    .poll(() => live(leader))
    .toEqual({
      cols,
      rows,
      cursor: { x: INPUT.length, y: prompt, visible: true },
    })
  const expected = await live(leader)
  await expect.poll(() => live(other)).toEqual(expected)
  await expect.poll(async () => (await visibleLines(other)).length).toBe(rows)
}

async function checkGrid(leader: Page, other: Page, writer: Page, marker: string) {
  const { cols, rows, generation } = (await observation(other)).latest!
  await sameScreen(leader, other, cols, rows)
  const canvas = other.locator('#terminal .ghostty-webgpu-canvas')
  const box = (await canvas.boundingBox())!
  const taller = (extra: number) => VIEWPORT.height + Math.round((extra * box.height) / rows)

  // A different proposal must not resize the PTY or either parser, even when both tabs are visible.
  const idle = writer === leader ? other : leader
  await idle.setViewportSize({ width: VIEWPORT.width, height: taller(3) })
  await using session = await current(idle)
  await expect.poll(() => session.evaluate((s) => s.geometry)).toEqual({ cols, rows: rows + 3 })
  await sameScreen(leader, other, cols, rows)
  expect((await observation(other)).latest!.generation).toBe(generation)

  const height = taller(2)
  await writer.setViewportSize({ width: VIEWPORT.width, height })
  await expect
    .poll(async () => (await observation(other)).latest)
    .toMatchObject({
      cols,
      rows: rows + 2,
      generation: generation + 1,
    })
  await primary(other, 'Two more rows', marker)
  await sameScreen(leader, other, cols, rows + 2)
  await writer.keyboard.press('Enter')
  for (const page of [leader, other]) await expect.poll(() => screen(page)).toMatch(/~\n❯\n~\n❯$/)
  await primary(other, 'Enter', marker)
  await sameScreen(leader, other, cols, rows + 2)
  const narrower = 35
  const width = VIEWPORT.width - Math.floor((narrower * box.width) / cols)
  await writer.setViewportSize({ width, height })
  await expect
    .poll(async () => (await observation(other)).latest)
    .toMatchObject({
      cols: cols - narrower,
      rows: rows + 2,
      generation: generation + 2,
    })
  await expect
    .poll(async () => {
      const applied = await canvas.boundingBox()
      return applied && Math.round((applied.width * cols) / box.width)
    })
    .toBe(cols - narrower)
  await primary(other, 'Narrower grid', marker)
  await sameScreen(leader, other, cols - narrower, rows + 2)
  await submit(other, String.raw`printf '\e[48;2;0;0;0m\e[2J\e[H\e[0mPRIMARY\n'`)
  await frame(other, 'PRIMARY\n' + PROMPT)
  await expectBackground(other, 'Explicit primary screen black', BLACK)
  await other.keyboard.press('Control+l')
  await frame(other, PROMPT)
  await expectBackground(other, 'After Ctrl+L', DEFAULT_BACKGROUND)
}

async function checkReplay(leader: Page, program: Program, scenario: Scenario) {
  await open(leader)
  await using owner = await current(leader)
  if (program === Program.Btop) await owner.evaluate((s) => s.installProgram('btop'))
  const token = 'primary-' + crypto.randomUUID().slice(0, 8)
  const marker = token + '-42'
  const pid = await shellPid(leader)
  await command(leader, 'echo ' + token + '-$((40+2))', marker)
  await using meter = await watchOutput(leader, { text: false })
  await launch(leader, program, scenario)
  const { other, produced, heldEnd } = await join(leader, program, scenario, meter.count)
  await mirrorReady(other)
  if (program === Program.Btop) {
    await running(other)
    await expectBackground(other, 'Restored btop background', BLACK, true)
    await redraw(other)
  } else {
    await frame(other, 'JOINED')
    await other.keyboard.press('m')
    await frame(other, 'MENU')
    await other.keyboard.press('Escape')
    await frame(other, 'REFRESHED')
    await expectBackground(other, 'Application black', BLACK)
  }
  const writer = scenario === Scenario.Late ? other : leader
  await writer.keyboard.press('q')
  await primary(leader, 'Leader after quit', marker)
  await primary(other, 'Follower after quit', marker)
  await checkGrid(leader, other, writer, marker)
  await submit(other, 'echo live-$$')
  for (const page of [leader, other]) {
    await expect.poll(() => screen(page)).toContain(`\nlive-${pid}\n~\n❯`)
  }
  const result = await observation(other)
  await test.info().attach('terminal-frames', {
    contentType: 'application/json',
    body: JSON.stringify({ produced, heldEnd, ...result }),
  })
  expect(result.errors).toEqual([])
  expect(result.cuts).toBe(0)
  expect(result.completed).toBe(result.starts.length)
  expect(result.starts).toHaveLength(scenario === Scenario.Late ? 1 : 2)
  const format = await owner.evaluate((s) => s.platform.terminalFormat)
  for (const start of result.starts) {
    expect(start.format).toBe(format)
    expect(start.size).toBeGreaterThan(0)
  }
  expect(result.starts.at(-1)!.at - heldEnd).toBeGreaterThan(CAPACITY[scenario])
}

for (const program of Object.values(Program)) {
  for (const scenario of Object.values(Scenario)) {
    test(`Console alternate-screen replay after ${scenario} with ${program}`, async ({
      playwright,
      browserName,
      launchOptions,
      baseURL,
    }) => {
      test.setTimeout(240_000)
      await withPersistentContext(
        playwright[browserName],
        { ...launchOptions, baseURL, viewport: VIEWPORT, deviceScaleFactor: 2 },
        async (context) => checkReplay(await context.newPage(), program, scenario),
        WorkspaceProfile.Cold,
      )
    })
  }
}
