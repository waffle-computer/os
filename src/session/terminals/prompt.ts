import type { PromptProvider } from '@waffle-os/prompt'
import type { RuntimeFilesystem } from '@waffle-os/runtime'
import { pause } from '../page-turn'
import { HOME } from '../storage'

export const PROMPT_MARK = '777;waffle-prompt;'
export const INPUT_MARK = '❯'
export const ERROR_MARK = '✗'
// ANSI indices follow the active palette, including text already in scrollback.
export const PromptColor = {
  Failure: 1,
  Success: 2,
  Worktree: 3,
  Directory: 4,
  Branch: 5,
} as const
export const BOLD_INDEX = '1;38;5;'
export const DIRECTORY_STYLE = BOLD_INDEX + PromptColor.Directory + 'm'

// Wait for a pause in typing or a burst of commands before competing for the filesystem.
const SETTLE_MS = 120

export interface PromptRequest {
  readonly cwd: string
  readonly columns: number
  readonly rows: number
  readonly signal: AbortSignal
  readonly update: (text: string) => void
  readonly lastEdit: () => number
}

export type RenderPrompt = (request: PromptRequest) => void

/** One borrowed provider per boot. Only a default interactive prompt loads it. */
export class ShellPrompt {
  private provider?: Promise<PromptProvider>
  private turn = 0
  private readonly activity = new WeakMap<AbortSignal, PromptRequest['lastEdit']>()

  constructor(
    private readonly fs: Pick<RuntimeFilesystem, 'root'>,
    private readonly lifetime: AbortSignal,
  ) {}

  readonly render: RenderPrompt = (request) => {
    if (this.lifetime.aborted || request.signal.aborted) return
    const signal = AbortSignal.any([this.lifetime, request.signal])
    this.activity.set(signal, request.lastEdit)
    void this.answer(request, signal).catch(() => {
      // A failed import or closed filesystem leaves the prompt Bash printed.
    })
  }

  /** The provider forwards this turn's signal through each lookup, including late updates. */
  private readonly waitForEdits = async (signal: AbortSignal) => {
    const lastEdit = this.activity.get(signal)
    if (!lastEdit) return
    for (;;) {
      const remaining = SETTLE_MS - (performance.now() - lastEdit())
      if (remaining <= 0) return
      await pause(remaining, signal)
    }
  }

  private async answer(request: PromptRequest, signal: AbortSignal) {
    await pause(SETTLE_MS, signal)
    await this.waitForEdits(signal)
    signal.throwIfAborted()
    this.provider ??= this.load().catch((error: unknown) => {
      this.provider = undefined
      throw error
    })
    const provider = await this.provider
    signal.throwIfAborted()
    const { cwd, columns, rows } = request
    const update = (text: string) => {
      if (text && !signal.aborted) request.update(text)
    }
    const text = await provider.render(
      {
        cwd,
        columns,
        rows,
        signal,
        turn: ++this.turn,
        lineEditor: 'bash',
        ps1: '',
        status: 0,
        pipestatus: [],
        jobs: 0,
        durationMs: undefined,
        variables: new Map([['HOME', HOME]]),
      },
      { signal, update },
    )
    if (text) update(text)
  }

  private async load() {
    const { createPrompt, promptFiles } = await import('./prompt-files')
    this.lifetime.throwIfAborted()
    const filesystem = await promptFiles(this.fs, this.lifetime, this.waitForEdits)
    return createPrompt({
      filesystem,
      config: {
        newline: false,
        layout: ['directory', 'git_branch', 'git_status'],
        segments: {
          directory: { truncationLength: 2, style: { fg: PromptColor.Directory } },
          git_branch: {
            prefix: '',
            symbol: '',
            style: { fg: PromptColor.Branch, bold: false, italic: true },
          },
          git_status: {
            prefix: '',
            suffix: '',
            style: { fg: PromptColor.Worktree, bold: false },
            conflicted: '! ',
            modified: '● ',
            untracked: '? ',
            unknown: '',
            stashed: '',
            deleted: '',
            staged: '',
            ahead: '',
            behind: '',
            diverged: '',
          },
        },
      },
    })
  }
}
