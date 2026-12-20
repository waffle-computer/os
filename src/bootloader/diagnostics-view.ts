import {
  BootDataset,
  BootKey,
  DiagnosticsAction,
  type ClipboardLike,
  type DiagnosticProbe,
  type DiagnosticSection,
  type DiagnosticsReport,
  type FirmwareInfo,
} from './contract'
import { formatDiagnosticsReport } from './diagnostics'
import { buildFrameHeader, element, errorText } from './dom'

const COPY_SUCCESS_TEXT = 'Report copied'
const COPY_BLOCKED_TEXT = 'Clipboard blocked by browser'
const LOADING_TEXT = 'Running read-only probes...'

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

function buildActionButton(
  doc: Document,
  action: string,
  keycap: string,
  label: string,
): HTMLButtonElement {
  const button = element(doc, 'button', 'boot-keybtn')
  button.type = 'button'
  button.dataset[BootDataset.Action] = action
  button.append(element(doc, 'span', 'boot-cap', keycap), element(doc, 'span', undefined, label))
  return button
}

function buildProbeRow(doc: Document, probe: DiagnosticProbe): HTMLElement {
  const row = element(doc, 'div', 'boot-diag-row')
  const label = element(doc, 'span', 'boot-diag-label', probe.label)
  const badge = element(doc, 'span', 'boot-diag-badge', probe.status)
  badge.dataset[BootDataset.ProbeStatus] = probe.status
  const detail = element(doc, 'span', 'boot-diag-detail', probe.detail)
  row.append(label, badge, detail)
  return row
}

function buildSection(doc: Document, section: DiagnosticSection): HTMLElement {
  const group = element(doc, 'div', 'boot-diag-group')
  group.append(element(doc, 'p', 'boot-section', section.title))
  const list = element(doc, 'div', 'boot-diag-list')
  for (const probe of section.probes) list.append(buildProbeRow(doc, probe))
  group.append(list)
  return group
}

function resolveClipboard(override: ClipboardLike | null | undefined): ClipboardLike | null {
  if (override !== undefined) return override
  const candidate = globalThis.navigator?.clipboard
  return typeof candidate?.writeText === 'function' ? candidate : null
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
  const onParentAbort = () => viewController.abort()
  signal.addEventListener('abort', onParentAbort, { once: true })

  const frame = element(doc, 'div', 'boot-frame')
  const body = element(doc, 'div', 'boot-body')
  const content = element(doc, 'div', 'boot-diag-content')
  const status = element(doc, 'p', 'boot-status', '')
  status.setAttribute('aria-live', 'polite')
  body.append(content, status)

  const foot = element(doc, 'div', 'boot-foot')
  const actions = element(doc, 'div', 'boot-actions')
  const copyButton = buildActionButton(doc, DiagnosticsAction.Copy, '[C]', 'Copy report')
  const rerunButton = buildActionButton(doc, DiagnosticsAction.Rerun, '[R]', 'Re-run')
  const backButton = buildActionButton(doc, DiagnosticsAction.Back, '[Esc]', 'Back')
  copyButton.disabled = true
  actions.append(copyButton, rerunButton, backButton)
  foot.append(actions)
  frame.append(buildFrameHeader(doc, 'WAFFLE OS FIRMWARE // DIAGNOSTICS'), body, foot)

  let latestReport: DiagnosticsReport | null = null
  let runController: AbortController | null = null
  let activeRun = 0

  function setStatus(text: string, isError = false): void {
    if (isError) status.dataset[BootDataset.Error] = 'true'
    else delete status.dataset[BootDataset.Error]
    status.textContent = text
  }

  function renderLoading(): void {
    content.replaceChildren()
    content.append(element(doc, 'p', 'boot-diag-loading', LOADING_TEXT))
  }

  function renderReport(report: DiagnosticsReport): void {
    const groups = element(doc, 'div', 'boot-diag-groups')
    for (const section of report.sections) groups.append(buildSection(doc, section))
    content.replaceChildren()
    content.append(groups)
  }

  function abortRun(): void {
    runController?.abort()
    runController = null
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
      content.replaceChildren()
      setStatus(`Diagnostics failed: ${errorText(error)}`, true)
    }
  }

  async function copyReport(): Promise<void> {
    if (!latestReport || viewController.signal.aborted) return
    const report = latestReport
    const target = resolveClipboard(clipboard)
    if (!target || typeof target.writeText !== 'function') {
      setStatus(COPY_BLOCKED_TEXT, true)
      return
    }
    try {
      await target.writeText(formatDiagnosticsReport(report))
      if (viewController.signal.aborted || latestReport !== report) return
      setStatus(COPY_SUCCESS_TEXT)
    } catch {
      if (viewController.signal.aborted) return
      setStatus(COPY_BLOCKED_TEXT, true)
    }
  }

  function dispose(): void {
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
