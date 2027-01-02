import type { PromptProvider } from '@waffle-os/prompt'
import type { RuntimeFilesystem } from '@waffle-os/runtime'
import { PYTHON, PYTHON_VERSION, type Image } from '../catalog'
import { HOME } from '../storage'

export const PROMPT_MARK = '777;waffle-prompt;'
export const INPUT_MARK = '❯'

// Let the PTY finish a burst of commands before competing for the filesystem.
const SETTLE_MS = 40

export interface PromptRequest {
  readonly cwd: string
  readonly columns: number
  readonly rows: number
  readonly signal: AbortSignal
  readonly update: (text: string) => void
}

export type RenderPrompt = (request: PromptRequest) => void

/** One borrowed provider per boot. Only a default interactive prompt loads it. */
export class ShellPrompt {
  private provider?: Promise<PromptProvider>
  private turn = 0

  constructor(
    private readonly fs: Pick<RuntimeFilesystem, 'root'>,
    private readonly image: Image,
    private readonly lifetime: AbortSignal,
  ) {}

  readonly render: RenderPrompt = (request) => {
    if (this.lifetime.aborted || request.signal.aborted) return
    const signal = AbortSignal.any([this.lifetime, request.signal])
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel)
      void this.answer(request, signal).catch(() => {
        // A failed import or closed filesystem leaves the prompt Bash printed.
      })
    }, SETTLE_MS)
    const cancel = () => clearTimeout(timer)
    signal.addEventListener('abort', cancel, { once: true })
  }

  private async answer(request: PromptRequest, signal: AbortSignal) {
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
    const filesystem = await promptFiles(this.fs, this.lifetime)
    const python = this.image.units.some((unit) => unit.name === PYTHON)
      ? PYTHON_VERSION
      : undefined
    return createPrompt({
      filesystem,
      versions: { python },
      config: {
        newline: false,
        layout: [
          'directory',
          'git_branch',
          'git_commit',
          'git_state',
          'git_status',
          'package',
          'python',
        ],
        segments: {
          git_branch: { symbol: '⎇ ', truncateLength: 32 },
          python: { symbol: 'Python ' },
        },
      },
    })
  }
}
