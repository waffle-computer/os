import Braces from '@lucide/solid/icons/braces'
import FileCode2 from '@lucide/solid/icons/file-code-corner'
import FileText from '@lucide/solid/icons/file-text'
import Folder from '@lucide/solid/icons/folder'
import { Match, Switch } from 'solid-js'
import { type FileEntry, Kind } from '../../session/home/files'

export function Glyph(props: { entry: FileEntry }) {
  return (
    <Switch
      fallback={
        <span class='wf-sheet'>
          <FileText size={23} />
        </span>
      }
    >
      <Match when={props.entry.kind === Kind.Directory}>
        <span class='wf-folder'>
          <Folder size={18} />
        </span>
      </Match>
      <Match when={props.entry.name.endsWith('.json')}>
        <span class='wf-sheet wf-json'>
          <Braces size={23} />
        </span>
      </Match>
      <Match when={props.entry.name.endsWith('.ts')}>
        <span class='wf-sheet wf-code'>
          <FileCode2 size={23} />
        </span>
      </Match>
    </Switch>
  )
}
