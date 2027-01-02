import { Switch, Match } from 'solid-js'
import { CommandPanel } from './commands'
import { Panel } from './contracts'
import { Lock } from './lock'
import { SystemMenu } from './system-menu'
import { Overview } from './overview'
import { ContextMenu } from './context-menu'
import type { Desktop } from './shell'

export function Panels(props: { desktop: Desktop }) {
  return (
    <Switch>
      <Match when={props.desktop.context} keyed>
        {(context) => <ContextMenu desktop={props.desktop} context={context} />}
      </Match>
      <Match when={props.desktop.commands} keyed>
        {(commands) => (
          <CommandPanel
            keys={props.desktop.panelKeys}
            items={commands.items()}
            onSearch={commands.searchFiles}
            shortcut={props.desktop.shortcut}
            onDismiss={() => props.desktop.dismiss()}
            onPick={(item) => props.desktop.pickCommand(item)}
          />
        )}
      </Match>
      <Match when={props.desktop.panel() === Panel.System}>
        <SystemMenu desktop={props.desktop} />
      </Match>
      <Match when={props.desktop.panel() === Panel.Workspaces}>
        <Overview desktop={props.desktop} />
      </Match>
      <Match when={props.desktop.panel() === Panel.Lock}>
        <Lock desktop={props.desktop} />
      </Match>
    </Switch>
  )
}
