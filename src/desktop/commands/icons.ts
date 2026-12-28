import type { LucideIcon } from '@lucide/solid'
import AppWindow from '@lucide/solid/icons/app-window'
import ArrowDown from '@lucide/solid/icons/arrow-down'
import ArrowLeft from '@lucide/solid/icons/arrow-left'
import ArrowRight from '@lucide/solid/icons/arrow-right'
import ArrowUp from '@lucide/solid/icons/arrow-up'
import ChevronsDownUp from '@lucide/solid/icons/chevrons-down-up'
import ChevronsLeftRight from '@lucide/solid/icons/chevrons-left-right'
import ChevronsRightLeft from '@lucide/solid/icons/chevrons-right-left'
import ChevronsUpDown from '@lucide/solid/icons/chevrons-up-down'
import CodeXml from '@lucide/solid/icons/code-xml'
import Columns3 from '@lucide/solid/icons/columns-3'
import Copy from '@lucide/solid/icons/copy'
import Expand from '@lucide/solid/icons/expand'
import FileSearch from '@lucide/solid/icons/file-search'
import FileText from '@lucide/solid/icons/file-text'
import Folder from '@lucide/solid/icons/folder'
import FolderOpen from '@lucide/solid/icons/folder-open'
import Fullscreen from '@lucide/solid/icons/fullscreen'
import LayoutGrid from '@lucide/solid/icons/layout-grid'
import LayoutPanelLeft from '@lucide/solid/icons/layout-panel-left'
import LockKeyhole from '@lucide/solid/icons/lock-keyhole'
import Monitor from '@lucide/solid/icons/monitor'
import Palette from '@lucide/solid/icons/palette'
import PanelBottom from '@lucide/solid/icons/panel-bottom'
import PanelLeft from '@lucide/solid/icons/panel-left'
import PanelRight from '@lucide/solid/icons/panel-right'
import PanelTop from '@lucide/solid/icons/panel-top'
import PanelsTopLeft from '@lucide/solid/icons/panels-top-left'
import Plus from '@lucide/solid/icons/plus'
import SendHorizontal from '@lucide/solid/icons/send-horizontal'
import Settings from '@lucide/solid/icons/settings'
import Settings2 from '@lucide/solid/icons/settings-2'
import SquareTerminal from '@lucide/solid/icons/square-terminal'
import X from '@lucide/solid/icons/x'
import { ArrangeAction, WmShortcut, type CatalogueEntry } from '../../wm'
import { CommandIcon, type Command, type CommandIconValue } from './list'

const icons: Record<CommandIconValue, LucideIcon> = {
  [CommandIcon.App]: LayoutGrid,
  [CommandIcon.Files]: Folder,
  [CommandIcon.Terminal]: SquareTerminal,
  [CommandIcon.Editor]: CodeXml,
  [CommandIcon.Settings]: Settings,
  [CommandIcon.Preference]: Settings2,
  [CommandIcon.File]: FileText,
  [CommandIcon.Copy]: Copy,
  [CommandIcon.Path]: FileSearch,
  [CommandIcon.Folder]: FolderOpen,
  [CommandIcon.Window]: AppWindow,
  [CommandIcon.Workspace]: Monitor,
  [CommandIcon.Move]: SendHorizontal,
  [CommandIcon.Add]: Plus,
  [CommandIcon.Overview]: PanelsTopLeft,
  [CommandIcon.Theme]: Palette,
  [CommandIcon.Layout]: LayoutGrid,
  [CommandIcon.Floating]: Copy,
  [CommandIcon.Tiling]: LayoutPanelLeft,
  [CommandIcon.Scrolling]: Columns3,
  [CommandIcon.Lock]: LockKeyhole,
}

const actions: Record<CatalogueEntry['id'], LucideIcon> = {
  [WmShortcut.NewTerminal]: SquareTerminal,
  [WmShortcut.CloseFocused]: X,
  [WmShortcut.FocusPrev]: ArrowLeft,
  [WmShortcut.FocusNext]: ArrowRight,
  [WmShortcut.CycleLayout]: LayoutGrid,
  [WmShortcut.ToggleMaximize]: Expand,
  [WmShortcut.ToggleFullscreen]: Fullscreen,
  [WmShortcut.ToggleOverview]: PanelsTopLeft,
  [ArrangeAction.StepLeft]: ArrowLeft,
  [ArrangeAction.StepRight]: ArrowRight,
  [ArrangeAction.StepUp]: ArrowUp,
  [ArrangeAction.StepDown]: ArrowDown,
  [ArrangeAction.Narrower]: ChevronsRightLeft,
  [ArrangeAction.Wider]: ChevronsLeftRight,
  [ArrangeAction.Shorter]: ChevronsDownUp,
  [ArrangeAction.Taller]: ChevronsUpDown,
  [ArrangeAction.LeftHalf]: PanelLeft,
  [ArrangeAction.RightHalf]: PanelRight,
  [ArrangeAction.TopHalf]: PanelTop,
  [ArrangeAction.BottomHalf]: PanelBottom,
  [ArrangeAction.TopLeftQuarter]: LayoutGrid,
  [ArrangeAction.TopRightQuarter]: LayoutGrid,
  [ArrangeAction.BottomLeftQuarter]: LayoutGrid,
  [ArrangeAction.BottomRightQuarter]: LayoutGrid,
  [ArrangeAction.LeftThird]: Columns3,
  [ArrangeAction.CenterThird]: Columns3,
  [ArrangeAction.RightThird]: Columns3,
}

export function commandIcon(item: Command): LucideIcon {
  return item.command ? actions[item.command] : icons[item.icon]
}
