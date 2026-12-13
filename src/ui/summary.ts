export const Reset = '\x1b[0m'
export const dim = (text: string) => `\x1b[2m${text}${Reset}`
export const bold = (text: string) => `\x1b[1;97m${text}${Reset}`

// Two pixels per cell. The lit rim faces up and left, the toasted edge down and right.
const palette: Record<string, string> = {
  h: '255;233;163',
  y: '255;218;109',
  g: '255;197;61',
  t: '228;150;38',
  c: '190;102;24',
  s: '150;66;22',
}
const pixels = [
  '  hhhhyyyy  ',
  ' hscyscyscg ',
  'hyctyctyctgt',
  'hyyyyyyyyygt',
  'hgscyscyscgt',
  'ygctyctyctgc',
  'yggggggggggc',
  'ygscgscgscgc',
  ' gctgctgctt ',
  '  tccccccc  ',
]
const WIDTH = pixels[0]!.length

function cell(upper: string, lower: string) {
  const top = palette[upper]
  const bottom = palette[lower]
  if (!top && !bottom) return Reset + ' '
  if (!top) return `${Reset}\x1b[38;2;${bottom}m▄`
  if (!bottom) return `${Reset}\x1b[38;2;${top}m▀`
  return `\x1b[38;2;${top};48;2;${bottom}m▀`
}

const waffle = Array.from({ length: pixels.length / 2 }, (_, row) => {
  const top = pixels[row * 2]!
  const bottom = pixels[row * 2 + 1]!
  return Array.from(top, (pixel, col) => cell(pixel, bottom[col]!)).join('')
})
const GAP = '  '
const repo = 'waffle-computer/os'
const help = 'type help, pkg list, status, or reset'
const source = `github.com/${repo}`

function details(seconds: string, cpus: number, available: number) {
  const boot = dim('Booted in ') + bold(seconds)
  const cpu = `on ${cpus} CPUs`
  const url = dim('Source  ') + source
  const commands = dim('Help    ') + help
  if (available >= 'Help    '.length + help.length)
    return ['', boot + dim(' ' + cpu), url, commands, '']
  const time = [boot, dim(cpu)]
  const address =
    available >= 'Source  '.length + source.length ? [url] : [dim('Source  ') + 'github.com/', repo]
  return time.concat(address, [dim('Help    ') + 'type help,', 'pkg list, status,', 'or reset'])
}

export function summary(ms: number, cpus: number, columns: number) {
  const seconds = `${(ms / 1000).toFixed(2)} s`
  const lines = details(seconds, cpus, columns - WIDTH - GAP.length)
  const rows = lines.map((text, index) => {
    const icon = waffle[index] ?? ' '.repeat(WIDTH)
    return icon + Reset + GAP + text
  })
  return '\r\n' + rows.join('\r\n') + '\r\n\r\n'
}
