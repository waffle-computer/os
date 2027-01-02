import { expect } from '@playwright/test'
import { command, screen } from './console'
import { isGpuReplayUrl, openDesktop } from './desktop'
import { current, test } from './workspace'

test('display SHM smoke: alpha ramps, retained damage, DPR resize, 20 surfaces, and zero GPU replay fetch', async ({
  page,
}) => {
  const requestedUrls: string[] = []
  page.on('request', (request) => {
    requestedUrls.push(request.url())
  })

  await openDesktop(page)
  await expect.poll(() => screen(page)).toContain('Waffle OS (wasm32-wasi)')

  // Desktop opens its display before the first client, but SHM needs no GPU replay.
  expect(requestedUrls.some((url) => isGpuReplayUrl(url))).toBe(false)

  const sessionHandle = await current(page)
  const report = await sessionHandle.evaluate(async (session) => {
    const display = await session.runtime.display()
    const host = document.createElement('div')
    host.style.cssText = 'position:fixed;left:0;top:0;pointer-events:none;z-index:20'
    document.body.append(host)

    const sample = async (
      canvas: HTMLCanvasElement,
      x: number,
      y: number,
      expectedWidth?: number,
      expectedHeight?: number,
      expectNonZeroAlpha = true,
    ): Promise<number[]> => {
      const deadline = performance.now() + 2000
      for (;;) {
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        )
        const bmp = await createImageBitmap(canvas)
        try {
          const dimsMatch =
            (expectedWidth === undefined || bmp.width === expectedWidth) &&
            (expectedHeight === undefined || bmp.height === expectedHeight)
          const probe = document.createElement('canvas')
          probe.width = expectedWidth ?? bmp.width
          probe.height = expectedHeight ?? bmp.height
          const ctx = probe.getContext('2d')!
          ctx.clearRect(0, 0, probe.width, probe.height)
          ctx.drawImage(bmp, 0, 0, probe.width, probe.height)
          const px = Array.from(ctx.getImageData(x, y, 1, 1).data)
          const ready = dimsMatch && (!expectNonZeroAlpha || px[3]! > 0)
          if (ready || performance.now() >= deadline) return px
        } finally {
          bmp.close()
        }
      }
    }

    const solidBgra = (w: number, h: number, b: number, g: number, r: number, a: number) => {
      const buf = new ArrayBuffer(w * h * 4)
      const u8 = new Uint8Array(buf)
      for (let i = 0; i < u8.length; i += 4) {
        u8[i] = b
        u8[i + 1] = g
        u8[i + 2] = r
        u8[i + 3] = a
      }
      return buf
    }

    try {
      // 1. Premultiplied ARGB8888 alpha ramp vs opaque XRGB8888 (alpha=0 forced to 255).
      const argbCanvas = document.createElement('canvas')
      argbCanvas.width = 4
      argbCanvas.height = 1
      argbCanvas.style.cssText = 'width:4px;height:1px'
      host.append(argbCanvas)
      const argbSurface = display.createSurface(argbCanvas)
      const rampBuf = new ArrayBuffer(4 * 4)
      const ramp = new Uint8Array(rampBuf)
      // px0: transparent, px1: ~50% premul red, px2: opaque green, px3: opaque blue (BGRA order)
      ramp.set([0, 0, 0, 0, 0, 0, 128, 128, 0, 255, 0, 255, 255, 0, 0, 255])
      await argbSurface.presentShm({
        width: 4,
        height: 1,
        format: display.formats.Argb8888,
        pixels: rampBuf,
        stride: 16,
      })
      const argbPx1 = await sample(argbCanvas, 1, 0)
      const argbPx0 = await sample(argbCanvas, 0, 0, undefined, undefined, false)
      const argbPx2 = await sample(argbCanvas, 2, 0)
      const argbPx3 = await sample(argbCanvas, 3, 0)

      const xrgbCanvas = document.createElement('canvas')
      xrgbCanvas.width = 4
      xrgbCanvas.height = 4
      xrgbCanvas.style.cssText = 'width:4px;height:4px'
      host.append(xrgbCanvas)
      const xrgbSurface = display.createSurface(xrgbCanvas)
      await xrgbSurface.presentShm({
        width: 4,
        height: 4,
        format: display.formats.Xrgb8888,
        // Alpha byte is 0x00 in memory; XRGB8888 must force alpha = 255.
        pixels: solidBgra(4, 4, 20, 180, 40, 0),
        stride: 16,
      })
      const xrgbPx = await sample(xrgbCanvas, 2, 2)

      // 2. Retained partial damage + DPR resize.
      const dmgCanvas = document.createElement('canvas')
      dmgCanvas.width = 32
      dmgCanvas.height = 32
      dmgCanvas.style.cssText = 'width:32px;height:32px'
      host.append(dmgCanvas)
      const dmgSurface = display.createSurface(dmgCanvas)
      await dmgSurface.presentShm({
        width: 32,
        height: 32,
        format: display.formats.Xrgb8888,
        pixels: solidBgra(32, 32, 255, 0, 0, 255), // blue
        stride: 32 * 4,
      })
      await dmgSurface.presentShm({
        width: 32,
        height: 32,
        format: display.formats.Xrgb8888,
        pixels: solidBgra(8, 8, 0, 0, 255, 255), // red patch
        packedRects: [{ x: 12, y: 12, width: 8, height: 8, byteOffset: 0, stride: 8 * 4 }],
      })
      const dmgOuter = await sample(dmgCanvas, 2, 2)
      const dmgInner = await sample(dmgCanvas, 16, 16)

      // DPR resize to 64x48 (different aspect ratio + non-uniform quadrant colors verify real resize)
      dmgCanvas.style.cssText = 'width:64px;height:48px'
      const resizedBuf = new ArrayBuffer(64 * 48 * 4)
      const resizedU8 = new Uint8Array(resizedBuf)
      for (let y = 0; y < 48; y++) {
        for (let x = 0; x < 64; x++) {
          const i = (y * 64 + x) * 4
          // Right half (x >= 32) is green, left half is magenta (BGRA)
          resizedU8[i] = x >= 32 ? 0 : 255
          resizedU8[i + 1] = x >= 32 ? 255 : 0
          resizedU8[i + 2] = x >= 32 ? 0 : 255
          resizedU8[i + 3] = 255
        }
      }
      await dmgSurface.presentShm({
        width: 64,
        height: 48,
        format: display.formats.Xrgb8888,
        pixels: resizedBuf,
        stride: 64 * 4,
      })
      const resizedLeftPx = await sample(dmgCanvas, 8, 24, 64, 48)
      const resizedRightPx = await sample(dmgCanvas, 48, 24, 64, 48)

      // 3. Synchronized revision staging across parent + child.
      const parentCanvas = document.createElement('canvas')
      parentCanvas.width = 16
      parentCanvas.height = 16
      const childCanvas = document.createElement('canvas')
      childCanvas.width = 8
      childCanvas.height = 8
      host.append(parentCanvas, childCanvas)
      const parentSurface = display.createSurface(parentCanvas)
      const childSurface = display.createSurface(childCanvas)
      const commit = await display.stageRevision(1, 1, [
        {
          surface: parentSurface,
          frame: {
            width: 16,
            height: 16,
            format: display.formats.Xrgb8888,
            pixels: solidBgra(16, 16, 200, 100, 50, 255),
            stride: 16 * 4,
          },
        },
        {
          surface: childSurface,
          frame: {
            width: 8,
            height: 8,
            format: display.formats.Xrgb8888,
            pixels: solidBgra(8, 8, 50, 100, 220, 255),
            stride: 8 * 4,
          },
        },
      ])
      const parentPx = await sample(parentCanvas, 8, 8)
      const childPx = await sample(childCanvas, 4, 4)

      // Clean up initial surfaces before 20-surface concurrency test.
      for (const s of [argbSurface, xrgbSurface, dmgSurface, parentSurface, childSurface]) {
        s.unmap()
        s.dispose()
      }

      // 4. More than 16 concurrent software surfaces (20 surfaces) + teardown.
      const many: {
        canvas: HTMLCanvasElement
        surface: ReturnType<typeof display.createSurface>
      }[] = []
      for (let i = 0; i < 20; i++) {
        const c = document.createElement('canvas')
        c.width = 16
        c.height = 16
        host.append(c)
        const s = display.createSurface(c)
        await s.presentShm({
          width: 16,
          height: 16,
          format: display.formats.Xrgb8888,
          pixels: solidBgra(16, 16, i * 10, 255 - i * 10, 40 + i * 8, 255),
          stride: 16 * 4,
        })
        many.push({ canvas: c, surface: s })
      }
      const firstManyPx = await sample(many[0]!.canvas, 8, 8)
      const lastManyPx = await sample(many[19]!.canvas, 8, 8)
      for (const item of many) {
        item.surface.unmap()
        item.surface.dispose()
      }

      return {
        argbPx0,
        argbPx1,
        argbPx2,
        argbPx3,
        xrgbPx,
        dmgOuter,
        dmgInner,
        resizedLeftPx,
        resizedRightPx,
        commitApplied: commit.applied,
        parentPx,
        childPx,
        manyCount: many.length,
        firstManyPx,
        lastManyPx,
      }
    } finally {
      host.remove()
    }
  })

  // Premultiplied ARGB8888 checks
  expect(report.argbPx0[3]).toBe(0)
  expect(report.argbPx1[3]).toBeGreaterThan(100)
  expect(report.argbPx1[3]).toBeLessThan(160)
  expect(report.argbPx1[0]).toBeGreaterThan(180)
  expect(report.argbPx2).toEqual([0, 255, 0, 255])
  expect(report.argbPx3).toEqual([0, 0, 255, 255])

  // Opaque XRGB8888 forces alpha = 255
  expect(report.xrgbPx).toEqual([40, 180, 20, 255])

  // Retained partial damage kept blue outside and updated red inside
  expect(report.dmgOuter).toEqual([0, 0, 255, 255])
  expect(report.dmgInner).toEqual([255, 0, 0, 255])

  // Resize updated backing size and pixels (left magenta, right green)
  expect(report.resizedLeftPx).toEqual([255, 0, 255, 255])
  expect(report.resizedRightPx).toEqual([0, 255, 0, 255])

  // Synchronized revision staged parent + child atomically
  expect(report.commitApplied).toBe(true)
  expect(report.parentPx).toEqual([50, 100, 200, 255])
  expect(report.childPx).toEqual([220, 100, 50, 255])

  // 20 concurrent software surfaces succeeded (>16 GPU surface limit)
  expect(report.manyCount).toBe(20)
  expect(report.firstManyPx).toEqual([40, 255, 0, 255])
  expect(report.lastManyPx).toEqual([40 + 19 * 8, 255 - 19 * 10, 19 * 10, 255])

  // Zero GPU replay chunk fetches during terminal + SHM session!
  const resourceUrls = await page.evaluate(() =>
    performance.getEntriesByType('resource').map((entry) => entry.name),
  )
  expect(requestedUrls.some((url) => isGpuReplayUrl(url))).toBe(false)
  expect(resourceUrls.some((url) => isGpuReplayUrl(url))).toBe(false)

  // Ghostty stays fully interactive after heavy surface create/teardown.
  await command(page, 'pwd', '/home/user')
})
