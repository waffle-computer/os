import { ExitCode, type HostCommandWriter } from '../session/host-commands'
import type { CommandValue, Result } from './contract'

type Success = Extract<Result, { ok: true }>

// Titles and errors can contain terminal instructions. Preserve their values in JSON.
function safe(text: string): string {
  return text.replace(
    /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu,
    (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'),
  )
}

function listing(result: Success) {
  const outputs = (result.outputs ?? []).map(({ id, layout }) => `${id} (${layout})`)
  const lines = ['Outputs: ' + outputs.join(', ')]
  for (const desk of result.desktops ?? []) {
    lines.push(`${desk.id}  ${desk.output}` + (desk.active ? '  active' : ''))
  }
  for (const win of result.windows ?? []) {
    const fields = [win.id, win.app, win.title, win.desktop, win.output]
    if (win.focused) fields.push('focused')
    if (win.hidden) fields.push('hidden')
    lines.push(fields.join('  '))
  }
  lines.push('Apps: ' + (result.apps ?? []).join(', '))
  return lines.map(safe).join('\n')
}

function value(text: CommandValue) {
  if (text === null) return 'none'
  if (typeof text === 'string') return safe(text)
  return `${text.width}x${text.height} at ${text.x},${text.y}`
}

function plain(result: Success): string {
  if (result.help !== undefined) return result.help.split('\n').map(safe).join('\n')
  if (result.windows) return listing(result)
  const parts = []
  if (result.target !== undefined && result.target !== result.after) parts.push(safe(result.target))
  if (result.before !== undefined && result.after !== undefined && result.changed)
    parts.push(value(result.before), '->')
  if (result.after !== undefined) parts.push(value(result.after))
  if (result.changed === false) parts.push('unchanged')
  return parts.join('  ') || 'OK'
}

export async function writeResult(writer: HostCommandWriter, json: boolean, result: Result) {
  if (json) await writer.stdout(safe(JSON.stringify(result)) + '\n')
  else if (result.ok) await writer.stdout(plain(result) + '\n')
  else await writer.stderr(safe(result.error) + '\n')
  if (result.ok) return writer.exit(ExitCode.Ok)
  return writer.exit(result.usage ? ExitCode.Usage : ExitCode.Error)
}
