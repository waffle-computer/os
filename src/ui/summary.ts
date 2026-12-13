export const Reset = '\x1b[0m'
export const dim = (text: string) => `\x1b[2m${text}${Reset}`
export const bold = (text: string) => `\x1b[1;97m${text}${Reset}`

const crust = '176;86;21'
const toasted = '214;130;26'
const gold = '255;197;61'
const light = '255;221;132'
const half = (upper: string, lower: string) => `\x1b[38;2;${upper};48;2;${lower}m▀`
const edge = (color: string, shape: string) => `${Reset}\x1b[38;2;${color}m${shape}`
const pockets = (top: string, bottom: string, ridge: string) => {
  const pair = half(top, bottom).repeat(2)
  return pair + ridge + pair + ridge + pair
}
const left = half(light, light)
const rim = half(crust, crust)
const waffle = [
  edge(light, '▄') + pockets(light, toasted, half(light, crust)) + edge(crust, '▄'),
  left + pockets(gold, crust, rim) + rim,
  left + pockets(toasted, gold, rim) + rim,
  left + pockets(crust, toasted, rim) + rim,
  edge(toasted, '▀') + pockets(gold, crust, half(toasted, crust)) + edge(crust, '▀'),
]
const WIDTH = 10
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
