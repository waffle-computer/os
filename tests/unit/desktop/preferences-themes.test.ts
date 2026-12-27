import { expect, test } from 'bun:test'
import { TerminalStyles } from '../../../src/terminal/appearance'
import { themes } from '../../../src/desktop/preferences'
import { parsePalette, terminalAppearance } from '../../../src/desktop/themes/colors'
import source from '../../../src/desktop/themes/palettes/tokyo-night/colors.toml?raw'
import { preload } from '../../../src/desktop/preferences/images'

const [tokyo] = themes

test('all Omarchy defaults supply validated palettes and stills from the pinned gallery', async () => {
  expect(tokyo.name).toBe('Tokyo Night')
  expect(tokyo.wallpapers[0].name).toBe('Liftoff')
  expect(new Set(themes.map((theme) => theme.key)).size).toBe(24)
  const walls = themes.flatMap((theme) => theme.wallpapers)
  expect(new Set(walls.map((wall) => wall.key)).size).toBe(88)
  for (const theme of themes) {
    const appearance = terminalAppearance(theme.colors, 15)
    const styles = new TerminalStyles(appearance)
    expect(styles.snapshot().background).toBe(theme.colors.background)
    expect(styles.snapshot().foreground).toBe(theme.colors.foreground)
    expect(styles.snapshot().selection.background).toBe(theme.colors.selection)
  }
  for (const wall of walls) {
    if (wall.url.startsWith('https:')) {
      expect(wall.url).toMatch(
        /^https:\/\/raw\.githubusercontent\.com\/omacom\/omarchy-themes-backgrounds\/250bfc944d55951bdc0bfdc4b64c00e7dde76919\/[a-z-]+\/[\da-z-]+\.(webp|jpg)$/,
      )
      continue
    }
    await checkLocal(wall.url)
    await checkLocal(wall.thumbnail)
  }
  for (const { wallpapers } of themes.slice(0, 4)) {
    expect(wallpapers[0].url).toStartWith('file:')
    expect(wallpapers[0].thumbnail).not.toBe(wallpapers[0].url)
  }
})

async function checkLocal(url: string) {
  const file = Bun.file(new URL(url))
  const header = await file.slice(0, 12).text()
  expect(header).toStartWith('RIFF')
  expect(header).toEndWith('WEBP')
}

test('Ghostty receives the Omarchy ANSI sequence and cursor', () => {
  const { palette } = terminalAppearance(tokyo.colors, 15)
  expect(palette?.cursor).toBe('#c0caf5')
  expect(palette?.ansi).toEqual([
    '#1a1b26',
    '#f7768e',
    '#9ece6a',
    '#e0af68',
    '#7aa2f7',
    '#ad8ee6',
    '#449dab',
    '#a9b1d6',
    '#414868',
    '#ff7a93',
    '#b9f27c',
    '#ff9e64',
    '#7da6ff',
    '#bb9af7',
    '#0db9d7',
    '#c0caf5',
  ])
})

test('TOML input can only supply named hex colors and a light or dark mode', () => {
  for (const invalid of [
    source + '\nred = "#123456"',
    source.replace('dark"', 'dusk"'),
    source.replace('accent =', 'missing ='),
    source.replace('#a9b1d6', 'url(https://invalid)'),
    source.replace('#eb927b', '#abc'),
    source.replace('"#75493d"', '[]'),
  ])
    expect(() => parsePalette(invalid)).toThrow()
  const { colors } = parsePalette(source + '\nscript = "ignored"\nwall = "url(x)"')
  expect(colors).toEqual(tokyo.colors)
})

test('background loading requests only first stills, skips the displayed one and survives failures', async () => {
  const urls: string[] = []
  const { signal } = new AbortController()
  await preload(tokyo.wallpapers[0], signal, async (url) => {
    urls.push(url)
    if (urls.length === 1) throw new Error('Offline')
    return new Response()
  })
  expect(urls).toEqual(themes.slice(1).map((theme) => theme.wallpapers[0].url))
})

test('disposal stops background loading before another request starts', async () => {
  const controller = new AbortController()
  const urls: string[] = []
  await preload(tokyo.wallpapers[0], controller.signal, async (url) => {
    urls.push(url)
    controller.abort()
    return new Response()
  })
  expect(urls).toHaveLength(1)
})
