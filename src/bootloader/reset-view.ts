import { ShellMode } from '../wm/contract'
import {
  BootDataset,
  BootKey,
  ResetAction,
  formatFirmwareMeta,
  type FirmwareInfo,
  type ResetActionValue,
} from './contract'
import {
  ResetStage,
  createResetController,
  type ResetController,
  type ResetControllerOptions,
  type ResetViewState,
} from './reset'
import {
  AlertTone,
  BadgeTone,
  ButtonTheme,
  CardMode,
  createActionButton,
  createAlertBanner,
  createBadge,
  createBlockLoader,
  createButton,
  createButtonGroup,
  createCard,
  type AlertToneValue,
  type ButtonThemeValue,
} from './wos'

const CONFIRM_MESSAGE =
  'Deletes all files in /home/user. Installed system programs stay intact. Site data is never cleared.'
const RESET_DONE_MESSAGE = 'OK: /home/user reset.'
const ERASED_DONE_MESSAGE = 'OK: Damaged workspace erased.'
const ERASE_WARNING_NOTE =
  'Erasing removes the damaged workspace files so Waffle OS can start clean on the next boot. Site data is never cleared.'

export const ResetKeyAction = {
  Back: 'back',
} as const
export type ResetKeyActionValue = (typeof ResetKeyAction)[keyof typeof ResetKeyAction]

/** Pure keyboard reducer for Reset sub-view; digit jump keys (1-4) are always disabled. */
export function resolveResetKey(key: string, allowBack: boolean): ResetKeyActionValue | null {
  if (key === BootKey.Escape && allowBack) return ResetKeyAction.Back
  return null
}

function buildTopBar(doc: Document, metaText: string): HTMLElement {
  const bar = doc.createElement('div')
  bar.className = 'boot-topbar'
  const title = doc.createElement('span')
  title.className = 'boot-title'
  title.textContent = 'WAFFLE OS FIRMWARE // RESET WORKSPACE'
  const badge = createBadge(doc, metaText, BadgeTone.Neutral)
  badge.classList.add('boot-meta-desktop')
  bar.append(title, badge)
  return bar
}

function buildResetButton(
  doc: Document,
  action: ResetActionValue,
  label: string,
  theme: ButtonThemeValue,
  onClick: () => void,
): HTMLButtonElement {
  const button = createButton(doc, { label, theme, onClick })
  button.dataset[BootDataset.Action] = action
  return button
}

function buildDetailParagraph(doc: Document, detail: string): HTMLParagraphElement {
  const paragraph = doc.createElement('p')
  paragraph.className = 'boot-reset-detail'
  paragraph.textContent = detail
  return paragraph
}

function buildLockedHint(doc: Document, text: string): HTMLParagraphElement {
  const hint = doc.createElement('p')
  hint.className = 'boot-reset-lock-hint'
  hint.textContent = text
  return hint
}

function buildStaticBackHint(doc: Document): HTMLElement {
  const hint = createActionButton(doc, {
    hotkey: 'ESC',
    label: 'BACK TO MENU',
    interactive: false,
  })
  hint.classList.add('boot-hints')
  return hint
}

export interface ResetViewOptions extends Omit<ResetControllerOptions, 'onStateChange'> {
  readonly doc: Document
  readonly firmware: FirmwareInfo
  readonly onBack: () => void
}

export interface ResetViewHandle {
  readonly frame: HTMLElement
  readonly focusInitial: () => void
  readonly handleKey: (key: string) => boolean
  readonly dispose: () => void
}

interface RenderedStage {
  readonly cardTitle: string
  readonly children: readonly Node[]
  readonly defaultFocus: HTMLButtonElement | null
  readonly bottomNodes: readonly Node[]
  readonly progressLabel?: HTMLSpanElement
}

function cardTitleFor(state: ResetViewState): string {
  if (state.stage === ResetStage.Confirm) return 'CONFIRM WORKSPACE RESET'
  if (state.stage === ResetStage.Running) return 'RESETTING WORKSPACE'
  if (state.stage === ResetStage.ResetDone || state.stage === ResetStage.ErasedDone) {
    return 'WORKSPACE READY'
  }
  if (state.stage === ResetStage.Booting) return 'STARTING WAFFLE OS'
  if (state.stage === ResetStage.Following) return 'WORKSPACE IN USE'
  if (state.stage === ResetStage.EraseConfirm) return 'DAMAGED WORKSPACE'
  return 'RESET FAILED'
}

/** Build and run the full-screen WOS Reset workspace sub-view. */
export function createResetView(options: ResetViewOptions): ResetViewHandle {
  const { doc, firmware, signal, onBack } = options
  const metaText = formatFirmwareMeta(firmware)

  const mobileMeta = doc.createElement('div')
  mobileMeta.className = 'boot-meta-mobile'
  mobileMeta.append(createBadge(doc, metaText, BadgeTone.Neutral))

  const cardSlot = doc.createElement('div')
  cardSlot.className = 'boot-reset-slot'

  const status = doc.createElement('div')
  status.className = 'boot-status boot-status-pinned'
  status.setAttribute('aria-live', 'polite')

  const inner = doc.createElement('div')
  inner.className = 'boot-main-inner'
  inner.append(mobileMeta, cardSlot)

  const main = doc.createElement('div')
  main.className = 'boot-main'
  main.append(inner)

  const bottomBar = doc.createElement('div')
  bottomBar.className = 'boot-bottombar'

  const frame = doc.createElement('div')
  frame.className = 'boot-frame'
  frame.append(buildTopBar(doc, metaText), main, status, bottomBar)

  let loaderAbort: AbortController | null = null
  let activeProgressLabel: HTMLSpanElement | null = null
  let initialFocusButton: HTMLButtonElement | null = null
  let renderedStage: string | null = null

  function stopLoader(): void {
    loaderAbort?.abort()
    loaderAbort = null
    activeProgressLabel = null
  }

  function leave(): void {
    if (!controller.canLeave()) return
    dispose()
    onBack()
  }

  function buildProgressNode(text: string): {
    readonly row: HTMLElement
    readonly label: HTMLSpanElement
  } {
    stopLoader()
    loaderAbort = new AbortController()
    const row = doc.createElement('div')
    row.className = 'boot-status-row boot-reset-progress'
    row.setAttribute('aria-live', 'polite')
    const label = doc.createElement('span')
    label.textContent = text
    row.append(createBlockLoader(doc, loaderAbort.signal), label)
    return { row, label }
  }

  function renderDoneStage(message: string, bootError: string | undefined): RenderedStage {
    const bootDesktop = buildResetButton(
      doc,
      ResetAction.BootDesktop,
      'Boot Desktop',
      ButtonTheme.Primary,
      () => void controller.bootTarget(ShellMode.Desktop),
    )
    const bootConsole = buildResetButton(
      doc,
      ResetAction.BootConsole,
      'Boot Console',
      ButtonTheme.Secondary,
      () => void controller.bootTarget(ShellMode.Console),
    )
    const back = buildResetButton(
      doc,
      ResetAction.Back,
      'Back to menu',
      ButtonTheme.Secondary,
      leave,
    )
    const children: Node[] = [
      createAlertBanner(doc, message, AlertTone.Ok),
      createButtonGroup(doc, [bootDesktop, bootConsole, back]),
    ]
    status.replaceChildren()
    if (bootError) {
      status.dataset[BootDataset.Error] = 'true'
      status.append(createAlertBanner(doc, `Boot failed: ${bootError}`, AlertTone.Error))
    } else {
      delete status.dataset[BootDataset.Error]
    }
    return {
      cardTitle: 'WORKSPACE READY',
      children,
      defaultFocus: bootDesktop,
      bottomNodes: [buildStaticBackHint(doc)],
    }
  }

  function renderActionFailureStage(
    message: string,
    detail: string | undefined,
    tone: AlertToneValue,
    primary: HTMLButtonElement,
    focusPrimary: boolean,
  ): RenderedStage {
    const back = buildResetButton(
      doc,
      ResetAction.Back,
      'Back to menu',
      ButtonTheme.Secondary,
      leave,
    )
    const children: Node[] = [createAlertBanner(doc, message, tone)]
    if (detail) children.push(buildDetailParagraph(doc, detail))
    children.push(createButtonGroup(doc, [primary, back]))
    return {
      cardTitle: 'RESET FAILED',
      children,
      defaultFocus: focusPrimary ? primary : back,
      bottomNodes: [buildStaticBackHint(doc)],
    }
  }

  function renderStage(state: ResetViewState): RenderedStage {
    delete status.dataset[BootDataset.Error]
    status.replaceChildren()

    if (state.stage === ResetStage.Confirm) {
      const cancel = buildResetButton(
        doc,
        ResetAction.Cancel,
        'Cancel',
        ButtonTheme.Secondary,
        leave,
      )
      const confirm = buildResetButton(
        doc,
        ResetAction.Confirm,
        'Reset /home/user',
        ButtonTheme.Danger,
        () => void controller.confirmReset(),
      )
      const backBarBtn = createActionButton(doc, {
        hotkey: 'ESC',
        label: 'BACK TO MENU',
        onClick: leave,
      })
      backBarBtn.dataset[BootDataset.Action] = ResetAction.Back
      return {
        cardTitle: cardTitleFor(state),
        children: [
          createAlertBanner(doc, CONFIRM_MESSAGE, AlertTone.Warn),
          createButtonGroup(doc, [cancel, confirm]),
        ],
        defaultFocus: cancel,
        bottomNodes: [backBarBtn],
      }
    }

    if (state.stage === ResetStage.Running) {
      const { row, label } = buildProgressNode(state.message)
      return {
        cardTitle: cardTitleFor(state),
        children: [row],
        defaultFocus: null,
        bottomNodes: [buildLockedHint(doc, 'Operation in progress...')],
        progressLabel: label,
      }
    }

    if (state.stage === ResetStage.Booting) {
      const doneText =
        state.previous === ResetStage.ErasedDone ? ERASED_DONE_MESSAGE : RESET_DONE_MESSAGE
      const { row, label } = buildProgressNode(state.targetLabel)
      return {
        cardTitle: cardTitleFor(state),
        children: [createAlertBanner(doc, doneText, AlertTone.Ok), row],
        defaultFocus: null,
        bottomNodes: [buildLockedHint(doc, 'Starting selected target...')],
        progressLabel: label,
      }
    }

    if (state.stage === ResetStage.ResetDone) {
      return renderDoneStage(RESET_DONE_MESSAGE, state.bootError)
    }

    if (state.stage === ResetStage.ErasedDone) {
      return renderDoneStage(ERASED_DONE_MESSAGE, state.bootError)
    }

    if (state.stage === ResetStage.Following) {
      const back = buildResetButton(
        doc,
        ResetAction.Back,
        'Back to menu',
        ButtonTheme.Secondary,
        leave,
      )
      return {
        cardTitle: cardTitleFor(state),
        children: [
          createAlertBanner(doc, state.message, AlertTone.Warn),
          createButtonGroup(doc, [back]),
        ],
        defaultFocus: back,
        bottomNodes: [buildStaticBackHint(doc)],
      }
    }

    if (state.stage === ResetStage.EraseConfirm) {
      const back = buildResetButton(
        doc,
        ResetAction.Back,
        'Back to menu',
        ButtonTheme.Secondary,
        leave,
      )
      const erase = buildResetButton(
        doc,
        ResetAction.Erase,
        'Erase damaged workspace',
        ButtonTheme.Danger,
        () => void controller.confirmErase(),
      )
      const children: Node[] = [createAlertBanner(doc, state.message, AlertTone.Error)]
      if (state.detail) children.push(buildDetailParagraph(doc, state.detail))
      children.push(
        buildDetailParagraph(doc, ERASE_WARNING_NOTE),
        createButtonGroup(doc, [back, erase]),
      )
      return {
        cardTitle: cardTitleFor(state),
        children,
        defaultFocus: back,
        bottomNodes: [buildStaticBackHint(doc)],
      }
    }

    if (state.stage === ResetStage.ResetFailed) {
      const retry = buildResetButton(
        doc,
        ResetAction.Retry,
        'Retry reset',
        ButtonTheme.Primary,
        () => void controller.retryReset(),
      )
      const close = buildResetButton(
        doc,
        ResetAction.CloseSession,
        'Close session',
        ButtonTheme.Secondary,
        () => void controller.closeSession(),
      )
      const children: Node[] = [createAlertBanner(doc, state.message, AlertTone.Error)]
      if (state.detail) children.push(buildDetailParagraph(doc, state.detail))
      children.push(createButtonGroup(doc, [retry, close]))
      return {
        cardTitle: cardTitleFor(state),
        children,
        defaultFocus: retry,
        bottomNodes: [buildLockedHint(doc, 'Choose Retry reset or Close session to continue.')],
      }
    }

    if (state.stage === ResetStage.Unavailable) {
      const children: Node[] = [createAlertBanner(doc, state.message, AlertTone.Error)]
      if (state.detail) children.push(buildDetailParagraph(doc, state.detail))
      return {
        cardTitle: cardTitleFor(state),
        children,
        defaultFocus: null,
        bottomNodes: [buildLockedHint(doc, 'Waiting for the previous session to release.')],
      }
    }

    if (state.stage === ResetStage.StartFresh) {
      const fresh = buildResetButton(
        doc,
        ResetAction.StartFresh,
        'Start fresh',
        ButtonTheme.Primary,
        () => void controller.startFresh(),
      )
      return renderActionFailureStage(state.message, state.detail, AlertTone.Error, fresh, false)
    }

    if (state.stage === ResetStage.Reload) {
      const reload = buildResetButton(
        doc,
        ResetAction.Reload,
        'Reload',
        ButtonTheme.Primary,
        () => void controller.reloadUpdate(),
      )
      return renderActionFailureStage(state.message, state.detail, AlertTone.Error, reload, true)
    }

    const retry = buildResetButton(
      doc,
      ResetAction.Retry,
      'Retry reset',
      ButtonTheme.Primary,
      () => void controller.retryReset(),
    )
    return renderActionFailureStage(
      state.message,
      state.detail,
      state.tone ?? AlertTone.Error,
      retry,
      false,
    )
  }

  function applyState(state: ResetViewState, moveFocus: boolean): void {
    if (
      state.stage === ResetStage.Running &&
      renderedStage === ResetStage.Running &&
      activeProgressLabel
    ) {
      activeProgressLabel.textContent = state.message
      return
    }
    stopLoader()
    renderedStage = state.stage
    const rendered = renderStage(state)
    activeProgressLabel = rendered.progressLabel ?? null
    const body = doc.createElement('div')
    body.className = 'boot-reset-body'
    for (const node of rendered.children) body.append(node)
    const card = createCard(doc, {
      title: rendered.cardTitle,
      mode: CardMode.Left,
      children: body,
    })
    cardSlot.replaceChildren()
    cardSlot.append(card.root)
    bottomBar.replaceChildren()
    for (const node of rendered.bottomNodes) bottomBar.append(node)
    initialFocusButton = rendered.defaultFocus
    if (moveFocus && rendered.defaultFocus) rendered.defaultFocus.focus()
  }

  const controller: ResetController = createResetController({
    signal,
    loadSession: options.loadSession,
    observeLoad: options.observeLoad,
    onSessionTouched: options.onSessionTouched,
    onStaleLoad: options.onStaleLoad,
    onBoot: options.onBoot,
    onStateChange: (next) => applyState(next, true),
  })

  function dispose(): void {
    stopLoader()
    controller.dispose()
  }

  applyState(controller.getState(), false)

  return {
    frame,
    focusInitial: () => initialFocusButton?.focus(),
    handleKey(key: string): boolean {
      const action = resolveResetKey(key, controller.canLeave())
      if (action === ResetKeyAction.Back) {
        leave()
        return true
      }
      return false
    },
    dispose,
  }
}
