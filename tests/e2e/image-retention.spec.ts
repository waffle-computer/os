import { expect } from '@playwright/test'
import { runShellCapture, shellPid } from './console'
import { holdAsset } from './held-asset'
import {
  current,
  open,
  reloadAndWaitForCleanup,
  test,
  watchDownload,
  WorkspaceProfile,
} from './workspace'

test.use({ workspaceProfile: WorkspaceProfile.Cold })

test('Bash can start siblings by its saved executable path after a library switch and pkg clean', async ({
  page,
}) => {
  test.setTimeout(300_000)
  const grep = await holdAsset(page, '**/grep.wasm')
  const archive = await holdAsset(page, '**/python-stdlib.tgz')
  try {
    await open(page)
    const owner = await current(page)
    const { generation } = await owner.evaluate((s) => s.status())
    const path = '/.waffle/images/' + generation
    const before = await runShellCapture(
      page,
      'exe=$(readlink /proc/$$/exe); bin=${exe%/*}; echo "$exe"; "$bin/echo" before',
    )
    expect(before).toEqual({ code: 0, stdout: path + '/bin/bash\nbefore\n', stderr: '' })
    archive.release()
    await owner.evaluate((s) => s.installProgram('python'))
    expect((await owner.evaluate((s) => s.status())).generation).not.toBe(generation)
    expect(await runShellCapture(page, '"$bin/echo" installed')).toEqual({
      code: 0,
      stdout: 'installed\n',
      stderr: '',
    })
    expect(await runShellCapture(page, 'pkg clean && "$bin/echo" after')).toEqual({
      code: 0,
      stdout: 'after\n',
      stderr: '',
    })

    const demand = await watchDownload(page, 'grep', await shellPid(page))
    const pending = runShellCapture(page, 'echo first | "$bin/grep" first')
    await expect.poll(demand.waiting).toBe(1)
    grep.release()
    expect(await pending).toEqual({ code: 0, stdout: 'first\n', stderr: '' })
    await expect
      .poll(() => owner.evaluate((s) => s.status()), { timeout: 120_000 })
      .toMatchObject({ pending: 0, failed: 0, held: [] })
    expect(await runShellCapture(page, 'echo again | "$bin/grep" again')).toEqual({
      code: 0,
      stdout: 'again\n',
      stderr: '',
    })
    const next = await reloadAndWaitForCleanup(page)
    expect(await next.evaluate((s, path) => s.runtime.filesystem.stat(path), path)).toBeUndefined()
  } finally {
    grep.release()
    archive.release()
  }
})
