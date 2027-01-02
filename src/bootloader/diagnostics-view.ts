import { describe } from '../session/state'
import {
  BootDataset,
  BootKey,
  BootView,
  formatFirmwareMeta,
  DiagnosticsAction,
  ProbeGroup,
  ProbeStatus,
  type ClipboardLike,
  type DiagnosticProbe,
  type DiagnosticSection,
  type DiagnosticsActionValue,
  type DiagnosticsReport,
  type FirmwareInfo,
  type ProbeStatusValue,
} from './contract'
import { formatDiagnosticsReport } from './diagnostics'
import { PROGRAM_LICENSES } from '../../scripts/program-contract'
import { resolveClipboard } from '../clipboard'
import { createBootFrame } from './frame'
import {
  AlertTone,
  BadgeTone,
  createActionButton,
  createAlertBanner,
  createBadge,
  createBlockLoader,
  createSection,
  createTable,
  type AlertToneValue,
  type BadgeToneValue,
  type TableCellContent,
} from './wos'

const COPY_SUCCESS_TEXT = 'Report copied'
const COPY_BLOCKED_TEXT = 'Clipboard blocked by browser'
const LOADING_TEXT = 'Running read-only probes...'

const PROBE_BADGE_TONE: Readonly<Record<ProbeStatusValue, BadgeToneValue>> = {
  [ProbeStatus.Pass]: BadgeTone.Ok,
  [ProbeStatus.Warn]: BadgeTone.Warn,
  [ProbeStatus.Fail]: BadgeTone.Error,
  [ProbeStatus.Fallback]: BadgeTone.Warn,
  [ProbeStatus.Info]: BadgeTone.Info,
}

export const DiagnosticsKeyAction = {
  Copy: 'copy',
  Rerun: 'rerun',
  Back: 'back',
} as const
export type DiagnosticsKeyActionValue =
  (typeof DiagnosticsKeyAction)[keyof typeof DiagnosticsKeyAction]

/** Pure keyboard reducer for the Diagnostics sub-view; digit jump keys are intentionally disabled. */
export function resolveDiagnosticsKey(key: string): DiagnosticsKeyActionValue | null {
  if (key === BootKey.Escape) return DiagnosticsKeyAction.Back
  const lower = key.toLowerCase()
  if (lower === BootKey.Copy) return DiagnosticsKeyAction.Copy
  if (lower === BootKey.Rerun) return DiagnosticsKeyAction.Rerun
  return null
}

function isButtonElement(node: HTMLElement): node is HTMLButtonElement {
  return node.tagName === 'BUTTON'
}

function buildActionControl(
  doc: Document,
  action: DiagnosticsActionValue,
  hotkey: string,
  label: string,
): HTMLButtonElement {
  const button = createActionButton(doc, { hotkey, label })
  button.dataset[BootDataset.Action] = action
  if (!isButtonElement(button)) {
    throw new Error(`Expected interactive button for diagnostics action ${action}`)
  }
  return button
}

function buildProbeBadge(doc: Document, probe: DiagnosticProbe): HTMLSpanElement {
  const badge = createBadge(doc, probe.status, PROBE_BADGE_TONE[probe.status])
  badge.dataset[BootDataset.ProbeStatus] = probe.status
  return badge
}

function buildSection(doc: Document, section: DiagnosticSection): HTMLElement {
  const rows: readonly (readonly TableCellContent[])[] = section.probes.map((probe) => [
    probe.label,
    buildProbeBadge(doc, probe),
    probe.detail,
  ])
  const table = createTable(doc, rows)
  table.classList.add('boot-diag-table')
  const group = createSection(doc, section.title, table)
  if (section.title === ProbeGroup.Build) {
    const licenses = doc.createElement('a')
    licenses.href = PROGRAM_LICENSES
    licenses.textContent = 'Program licenses'
    group.append(licenses)
  }
  return group
}

export interface DiagnosticsViewOptions {
  readonly doc: Document
  readonly firmware: FirmwareInfo
  readonly signal: AbortSignal
  readonly runDiagnostics: (
    firmware: FirmwareInfo,
    signal?: AbortSignal,
  ) => Promise<DiagnosticsReport>
  readonly clipboard: ClipboardLike | null | undefined
  readonly onBack: () => void
}

export interface DiagnosticsViewHandle {
  readonly frame: HTMLElement
  readonly focusInitial: () => void
  readonly handleKey: (key: string) => boolean
  readonly dispose: () => void
}

/** Build and run the read-only Diagnostics sub-view with AbortController-scoped probes. */
export function createDiagnosticsView(options: DiagnosticsViewOptions): DiagnosticsViewHandle {
  const { doc, firmware, signal, runDiagnostics, clipboard, onBack } = options
  const viewController = new AbortController()
  let latestReport: DiagnosticsReport | null = null
  let runController: AbortController | null = null
  let loadingController: AbortController | null = null
  let activeRun = 0

  function stopLoading(): void {
    loadingController?.abort()
    loadingController = null
  }

  function abortRun(): void {
    runController?.abort()
    runController = null
  }

  const onParentAbort = () => {
    stopLoading()
    abortRun()
    viewController.abort()
  }
  signal.addEventListener('abort', onParentAbort, { once: true })

  const content = doc.createElement('div')
  content.setAttribute('role', 'group')
  content.setAttribute('aria-label', 'Diagnostics')

  const copyButton = buildActionControl(doc, DiagnosticsAction.Copy, 'C', 'Copy report')
  const rerunButton = buildActionControl(doc, DiagnosticsAction.Rerun, 'R', 'Re-run')
  const backButton = buildActionControl(doc, DiagnosticsAction.Back, 'Esc', 'Back')
  copyButton.disabled = true

  const { frame, status, bottomBar } = createBootFrame(doc, BootView.Diagnostics, content)
  bottomBar.append(copyButton, rerunButton, backButton)

  function setStatus(text: string, tone: AlertToneValue = AlertTone.Ok): void {
    if (!text) {
      delete status.dataset[BootDataset.Error]
      status.replaceChildren()
      return
    }
    if (tone === AlertTone.Error) status.dataset[BootDataset.Error] = 'true'
    else delete status.dataset[BootDataset.Error]
    status.replaceChildren()
    status.append(createAlertBanner(doc, text, tone))
  }

  function renderLoading(): void {
    stopLoading()
    loadingController = new AbortController()
    const row = doc.createElement('span')
    row.className = 'boot-status-row boot-diag-loading'
    const label = doc.createElement('span')
    label.textContent = `${LOADING_TEXT} ${formatFirmwareMeta(firmware)}`
    row.append(createBlockLoader(doc, loadingController.signal), label)
    content.replaceChildren()
    content.append(row)
  }

  function renderReport(report: DiagnosticsReport): void {
    stopLoading()
    const groups = doc.createElement('div')
    groups.className = 'boot-diag-groups'
    for (const section of report.sections) groups.append(buildSection(doc, section))
    content.replaceChildren()
    content.append(groups)
  }

  async function executeProbes(): Promise<void> {
    if (viewController.signal.aborted) return
    abortRun()
    const runId = ++activeRun
    const current = new AbortController()
    runController = current
    latestReport = null
    copyButton.disabled = true
    setStatus('')
    renderLoading()
    try {
      const report = await runDiagnostics(firmware, current.signal)
      if (runId !== activeRun || current.signal.aborted || viewController.signal.aborted) return
      latestReport = report
      copyButton.disabled = false
      renderReport(report)
    } catch (error) {
      if (runId !== activeRun || current.signal.aborted || viewController.signal.aborted) return
      stopLoading()
      content.textContent = formatFirmwareMeta(firmware)
      setStatus(`Diagnostics failed: ${describe(error)}`, AlertTone.Error)
    }
  }

  async function copyReport(): Promise<void> {
    if (!latestReport || viewController.signal.aborted) return
    const report = latestReport
    const target = resolveClipboard(clipboard)
    if (!target) {
      setStatus(COPY_BLOCKED_TEXT, AlertTone.Error)
      return
    }
    try {
      await target.writeText(formatDiagnosticsReport(report))
      if (viewController.signal.aborted || latestReport !== report) return
      setStatus(COPY_SUCCESS_TEXT, AlertTone.Ok)
    } catch {
      if (viewController.signal.aborted) return
      setStatus(COPY_BLOCKED_TEXT, AlertTone.Error)
    }
  }

  function dispose(): void {
    stopLoading()
    abortRun()
    signal.removeEventListener('abort', onParentAbort)
    viewController.abort()
  }

  function leave(): void {
    dispose()
    onBack()
  }

  copyButton.addEventListener('click', () => void copyReport(), { signal: viewController.signal })
  rerunButton.addEventListener('click', () => void executeProbes(), {
    signal: viewController.signal,
  })
  backButton.addEventListener('click', leave, { signal: viewController.signal })

  void executeProbes()

  return {
    frame,
    focusInitial: () => backButton.focus(),
    handleKey(key: string): boolean {
      const action = resolveDiagnosticsKey(key)
      if (!action) return false
      if (action === DiagnosticsKeyAction.Back) {
        leave()
        return true
      }
      if (action === DiagnosticsKeyAction.Copy) {
        void copyReport()
        return true
      }
      void executeProbes()
      return true
    },
    dispose,
  }
}
