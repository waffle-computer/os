import { parsePalette } from './colors'

export interface Wallpaper {
  readonly key: string
  readonly name: string
  readonly url: string
  readonly thumbnail: string
}

export interface Theme extends Readonly<ReturnType<typeof parsePalette>> {
  readonly key: string
  readonly name: string
  readonly wallpapers: readonly [Wallpaper, ...Wallpaper[]]
}

const gallery =
  'https://raw.githubusercontent.com/omacom/omarchy-themes-backgrounds/250bfc944d55951bdc0bfdc4b64c00e7dde76919'

function wallpaper(theme: string, file: string, bundled: boolean): Wallpaper {
  const stem = file.replace(/\.(jpg|webp)$/, '')
  const key = `${theme}-${stem}`
  const title = stem
    .replace(/^(\d+)-white$/, 'white $1')
    .replace(/^\d+-/, '')
    .replaceAll('-', ' ')
  const name = title.charAt(0).toUpperCase() + title.slice(1)
  const url = bundled
    ? new URL(`./stills/${key}.webp`, import.meta.url).href
    : `${gallery}/${theme}/${file}`
  const thumbnail = bundled ? new URL(`./thumbs/${key}.webp`, import.meta.url).href : url
  return Object.freeze({ key, name, url, thumbnail })
}

export function theme(
  key: string,
  name: string,
  source: string,
  local: readonly string[],
  extra: readonly string[],
): Theme {
  const [first, ...rest] = local
    .map((file) => wallpaper(key, file, true))
    .concat(extra.map((file) => wallpaper(key, file, false)))
  if (!first) throw new TypeError('Expected a wallpaper')
  const wallpapers = [first, ...rest] as const
  return Object.freeze({
    key,
    name,
    ...parsePalette(source),
    wallpapers: Object.freeze(wallpapers),
  })
}
