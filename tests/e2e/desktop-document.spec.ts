import { expect, test, type Page } from '@playwright/test'
import { readdirSync, readFileSync } from 'node:fs'
import { build } from 'vite'
import type { SecondaryDesktopDocument } from '../../src/ui/desktop-document'
import { navigate } from './navigation'

declare global {
  interface Window {
    documents: typeof import('../../src/ui/desktop-document')
    secondary: SecondaryDesktopDocument
    owning: AbortController
    issue?: string
    revisions: number[]
  }
}

let built: Promise<string> | undefined

async function bundleDocument(): Promise<string> {
  const result = await build({
    configFile: false,
    logLevel: 'error',
    build: {
      write: false,
      lib: { entry: 'src/ui/desktop-document.ts', name: 'documents', formats: ['iife'] },
    },
  })
  const first = Array.isArray(result) ? result[0] : result
  if (!first || !('output' in first)) throw Error('Missing document fixture')
  return first.output[0].code
}

test.beforeEach(async ({ page }) => {
  const code = await (built ??= bundleDocument())
  const links = readdirSync('dist/assets')
    .filter((p) => p.endsWith('.css'))
    .map((p) => `<link rel="stylesheet" href="/assets/${p}">`)
    .join('')
  await page.route('**/document-fixture', (r) =>
    r.fulfill({
      contentType: 'text/html',
      headers: {
        'cross-origin-opener-policy': 'same-origin',
        'cross-origin-embedder-policy': 'require-corp',
      },
      body: '<!doctype html><title>Desktop test</title>' + links + '<button>Open</button>',
    }),
  )
  await navigate(page, '/document-fixture')
  // A page route still active on the opener can strand its about:blank child's stylesheets.
  await page.unroute('**/document-fixture')
  // The built page sets the height of main in inline CSS, before the desktop bundles load.
  await page.evaluate(
    (html) => {
      const index = new DOMParser().parseFromString(html, 'text/html')
      document.head.prepend(...index.head.querySelectorAll('style'))
    },
    readFileSync('dist/index.html', 'utf8'),
  )
  await page.addScriptTag({ content: code })
  await page.evaluate(setup)
})

function setup() {
  window.owning = new AbortController()
  window.revisions = []
  const receive = (output: SecondaryDesktopDocument) => {
    window.secondary = output
    output.subscribe((next) => window.revisions.push(next.revision), window.owning.signal)
  }
  const fail = (error: unknown) => {
    window.issue = String(error)
  }
  document.querySelector('button')!.onclick = () => {
    void window.documents.openDesktopDocument(document, window.owning.signal).then(receive, fail)
  }
}

async function popup(page: Page) {
  const created = page.waitForEvent('popup')
  await page.getByRole('button').click()
  const child = await created
  await page.waitForFunction(() => window.secondary || window.issue)
  expect(await page.evaluate(() => window.issue)).toBeUndefined()
  return child
}

test('the opener observes an empty styled child and retires its geometry on close', async ({
  page,
}) => {
  const child = await popup(page)
  const start = await page.evaluate(() => {
    const { document: doc, controls, stage, read } = window.secondary
    const sample = read()!
    return {
      scripts: doc.scripts.length,
      slot: controls.nextElementSibling === stage,
      height: stage.getBoundingClientRect().height,
      id: stage.id,
      position: doc.defaultView!.getComputedStyle(stage).position,
      font: Array.from(doc.fonts).some(
        (face) => face.status === 'loaded' && face.family.includes('JetBrains'),
      ),
      revision: sample.revision,
      kind: sample.placement.kind,
    }
  })
  expect(start).toMatchObject({
    scripts: 0,
    slot: true,
    id: 'desktop-stage',
    position: 'relative',
    font: true,
    kind: 'uncertain',
  })
  expect(start.height).toBeGreaterThan(0)
  const size = { width: 650, height: 493 }
  await child.setViewportSize(size)
  await expect
    .poll(() => page.evaluate(() => window.revisions.at(-1)))
    .toBeGreaterThan(start.revision)
  expect(await page.evaluate(() => window.secondary.read()?.layoutWidth)).toBe(size.width)
  expect(await child.locator('#desktop-stage').boundingBox()).toMatchObject(size)
  await child.close()
  await page.waitForFunction(() => window.secondary.lifetime.aborted)
  expect(await page.evaluate(() => window.secondary.read())).toBeUndefined()
})

test('a navigation retires the exact child and cancellation leaves the replacement open', async ({
  page,
}) => {
  const child = await popup(page)
  await child.route('**/replacement', (r) =>
    r.fulfill({
      contentType: 'text/html',
      headers: {
        'cross-origin-opener-policy': 'same-origin',
        'cross-origin-embedder-policy': 'require-corp',
      },
      body: '<title>Replacement</title>',
    }),
  )
  await navigate(child, '/replacement')
  await page.waitForFunction(() => window.secondary.lifetime.aborted)
  await page.evaluate(() => window.owning.abort())
  await expect(child).toHaveTitle('Replacement')
  await child.close()
})

test('an aborted request never opens and an active child closes with its owner', async ({
  page,
}) => {
  expect(
    await page.evaluate(async () => {
      const signal = AbortSignal.abort()
      try {
        await window.documents.openDesktopDocument(document, signal)
        return false
      } catch (error) {
        return error === signal.reason
      }
    }),
  ).toBe(true)
  const child = await popup(page)
  const closed = child.waitForEvent('close')
  await page.evaluate(() => window.owning.abort())
  await closed
  expect(await page.evaluate(() => window.secondary.lifetime.aborted)).toBe(true)
})

test('trusted local movement calibrates independently of an untouched destination', async ({
  page,
}) => {
  const child = await popup(page)
  await child.setViewportSize({ width: 650, height: 493 })
  await expect.poll(() => page.evaluate(() => window.secondary.read()?.layoutWidth)).toBe(650)
  const initial = await page.evaluate(() => {
    const { document: doc, stage, read } = window.secondary
    const Mouse = doc.defaultView!.PointerEvent
    for (const clientX of [12, 220, 550])
      stage.dispatchEvent(
        new Mouse('pointermove', {
          bubbles: true,
          pointerType: 'mouse',
          isPrimary: true,
          clientX,
          clientY: clientX / 2,
          screenX: clientX + 9,
          screenY: clientX / 2 + 10,
        }),
      )
    return read()?.placement.kind
  })
  expect(initial).toBe('uncertain')
  const observed = await page.evaluateHandle(() => {
    const samples: number[][] = []
    window.secondary.document.addEventListener(
      'pointermove',
      (event) => {
        if (event.isTrusted) samples.push([event.screenX, event.screenY])
      },
      { signal: window.secondary.lifetime },
    )
    return samples
  })
  for (const x of [32, 240, 610]) await child.mouse.move(x, x * 0.7)
  const samples = await observed.jsonValue()
  expect(samples.length).toBeGreaterThanOrEqual(3)
  const found = await page.evaluate(() => window.secondary.read()?.placement)
  if (samples.every((point) => point[0] === 0 && point[1] === 0)) {
    expect(found).toEqual({ kind: 'uncertain', reason: 'inconsistent' })
  } else {
    expect(found?.kind).toBe('measured')
    if (found?.kind !== 'measured') throw Error('Missing pointer calibration')
    expect(found.x.scale).toBeCloseTo(1, 2)
    expect(found.y.scale).toBeCloseTo(1, 2)
  }
  await child.setViewportSize({ width: 720, height: 500 })
  await expect.poll(() => page.evaluate(() => window.secondary.read()?.layoutWidth)).toBe(720)
  expect(await page.evaluate(() => window.secondary.read()?.placement)).toEqual({
    kind: 'uncertain',
    reason: 'changed',
  })
  await child.close()
})

test('abort during setup withdraws the child before publication', async ({ page }) => {
  await page.getByRole('button').evaluate((button) => {
    button.addEventListener('click', () => window.owning.abort(), { once: true })
  })
  await page.getByRole('button').click()
  await page.waitForFunction(() => Boolean(window.issue))
  expect(await page.evaluate(() => Boolean(window.secondary))).toBe(false)
  await expect.poll(() => page.context().pages().length).toBe(1)
})

test('main observation stops on abort without closing the main document', async ({ page }) => {
  const result = await page.evaluate(() => {
    const stage = document.createElement('div')
    document.body.append(stage)
    const owner = new AbortController()
    const main = window.documents.observeDesktop(stage, owner.signal)
    const revisions: number[] = []
    main.subscribe((value) => revisions.push(value.revision), owner.signal)
    owner.abort()
    return { aborted: main.lifetime.aborted, revisions, ended: main.read() === undefined }
  })
  expect(result).toEqual({ aborted: true, revisions: [1], ended: true })
  expect(page.isClosed()).toBe(false)
})

test('a subscriber can bind another view and retire its stage during delivery', async ({
  page,
}) => {
  // The number of deliveries varies. In Firefox, the window or screen values can change once more
  // shortly after the page opens. So compare which deliveries each subscriber got.
  const run = await page.evaluateHandle(() => {
    const stage = document.createElement('div')
    document.body.append(stage)
    const view = window.documents.observeDesktop(stage, window.owning.signal)
    type Viewport = NonNullable<ReturnType<typeof view.read>>
    const seen = { shared: [] as number[][], nested: [] as number[][], after: [] as number[][] }
    const record = (list: number[][]) => (next: Viewport) => {
      list.push([next.revision, next.layoutWidth])
    }
    const shared = record(seen.shared)
    const cancelled = new AbortController()
    view.subscribe(shared, cancelled.signal)
    view.subscribe(shared, window.owning.signal)
    cancelled.abort()
    let bound = false
    view.subscribe((next) => {
      if (next.layoutWidth === 803) stage.remove()
      if (next.layoutWidth !== 702 || bound) return
      bound = true
      view.subscribe(record(seen.nested), window.owning.signal)
    }, window.owning.signal)
    view.subscribe(record(seen.after), window.owning.signal)
    return { view, seen }
  })
  const seen = () => run.evaluate((s) => s.seen)
  const at = (width: number, list: number[][]) => list.filter((entry) => entry[1] === width)

  await page.setViewportSize({ width: 702, height: 591 })
  await expect.poll(async () => at(702, (await seen()).after).length).toBeGreaterThan(0)
  const resized = await seen()
  // The cancelled subscription got the first value only. The nested one starts with the delivery
  // that made it, and gets that one once.
  expect(resized.shared.slice(1)).toEqual(resized.after)
  expect(resized.nested).toEqual(at(702, resized.after))

  await page.setViewportSize({ width: 803, height: 604 })
  await expect.poll(() => run.evaluate((s) => s.view.lifetime.aborted)).toBe(true)
  const retired = await seen()
  // Removing the stage ends that delivery, so later subscribers never hear of it.
  expect(at(803, retired.shared)).toHaveLength(1)
  expect(retired.shared.slice(1, -1)).toEqual(retired.after)
  expect(at(803, retired.nested)).toEqual([])
})

test('failed child styles retire the popup without publishing an output', async ({ page }) => {
  await page.evaluate(() => {
    const link = document.createElement('link')
    link.rel = 'stylesheet'
    link.href = '/missing-desktop.css'
    document.head.append(link)
  })
  await page.getByRole('button').click()
  await expect.poll(() => page.evaluate(() => window.issue)).toContain('desktop stylesheet')
  await expect.poll(() => page.context().pages().length).toBe(1)
  expect(await page.evaluate(() => Boolean(window.secondary))).toBe(false)
})
