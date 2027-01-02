import { expect, type Page } from '@playwright/test'
import { RELEASE_ORIGIN } from '../../scripts/release-pin'
import { Mode, type HomeDefault } from '../../src/session/catalog'
import { Kind } from '../../src/session/disk'
import { HOME } from '../../src/session/storage'
import { ShellMode } from '../../src/shell-mode'
import { runShellCapture, submit } from './console'
import { navigate } from './navigation'
import {
  closeSession,
  current,
  type Fixture,
  loaded,
  open,
  ready,
  reset,
  sessionState,
  shellUrl,
  test,
  waitForReboot,
  WorkspaceProfile,
} from './workspace'

test.use({ workspaceProfile: WorkspaceProfile.Cold })

const BASHRC = '.bashrc'
const CONFIG = '.config'
const DIRECTORY = `${CONFIG}/btop`
const PROFILE: HomeDefault = {
  path: `${DIRECTORY}/btop.conf`,
  text: 'shown_boxes = "cpu proc"\nproc_mem_bytes = True\nshow_disks = False\nshow_cpu_freq = False\n',
}
const GUEST = { uid: 1000, gid: 1000 }
const SELECTED = 'test:profile-selected'

test.describe.configure({ timeout: 180_000 })

// The session takes a shared site lock before it creates a runtime. Hold it exclusively until
// the built page has loaded its own session, then simulate a previous image without defaults.
async function openWithoutProfile(page: Page) {
  const gate = await page.addInitScript((event) => {
    const selected = Promise.withResolvers<void>()
    window.addEventListener(event, () => selected.resolve(), { once: true })
    void navigator.locks.request('waffle-os-running', () => selected.promise)
  }, SELECTED)
  try {
    await navigate(page, shellUrl('/', ShellMode.Console))
    await loaded(page)
    const owner = await current(page)
    await owner.evaluate(({ platform, runtime }) => {
      if (runtime) throw new Error('Runtime started before image selection')
      platform.image = { ...platform.image, homeDefault: undefined }
    })
  } finally {
    await gate.dispose()
    await page.evaluate((event) => window.dispatchEvent(new Event(event)), SELECTED)
  }
  await ready(page)
}

const PROFILE_TREE = {
  home: HOME,
  paths: [BASHRC, CONFIG, DIRECTORY, PROFILE.path],
  mask: Mode.Permissions,
}

async function permissions({ runtime }: Fixture, { home, paths, mask }: typeof PROFILE_TREE) {
  const root = await runtime.filesystem.root(home, { symlinks: 'reject' })
  try {
    const entries = []
    for (const path of paths) {
      const { kind, uid, gid, mode } = await root.stat(path, { follow: false })
      entries.push({ kind, uid, gid, mode: mode & mask })
    }
    return entries
  } finally {
    await root.close()
  }
}

test('a fresh home gets private, guest-editable Bash and btop files without downloading them', async ({
  page,
}) => {
  const requests: string[] = []
  page.context().on('request', (request) => {
    const url = new URL(request.url())
    if (url.origin === RELEASE_ORIGIN || /home-defaults|btop\.conf|\.bashrc/.test(url.pathname))
      requests.push(url.origin + url.pathname)
  })
  await open(page)
  const owner = await current(page)
  const allowed = await owner.evaluate(({ platform: { image } }) =>
    Object.values(image.urls).concat(
      Object.values(image.payloads).map((descriptor) => descriptor.url),
      image.units.flatMap((unit) => unit.receipt.copies ?? []),
    ),
  )
  expect(requests.length).toBeGreaterThan(0)
  expect(requests.filter((url) => !allowed.includes(url))).toEqual([])
  const directory = { ...GUEST, kind: Kind.Directory, mode: Mode.Private }
  expect(await owner.evaluate(permissions, PROFILE_TREE)).toEqual([
    { ...GUEST, kind: Kind.File, mode: 0o600 },
    directory,
    directory,
    { ...GUEST, kind: Kind.File, mode: 0o600 },
  ])
  const tree = await runShellCapture(page, 'find /home -print')
  expect(tree.code).toBe(0)
  expect(tree.stderr).toBe('')
  // Interactive Bash can save its first command at the next prompt.
  const paths = tree.stdout
    .trimEnd()
    .split('\n')
    .filter((name) => name !== `${HOME}/.bash_history`)
  expect(paths.toSorted()).toEqual(
    ['/home', HOME].concat(PROFILE_TREE.paths.map((path) => `${HOME}/${path}`)),
  )
  const edit = `command -v btop && cat ${PROFILE.path} && echo edited > ${PROFILE.path}`
  expect(await runShellCapture(page, edit)).toEqual({
    code: 0,
    stdout: `/usr/bin/btop\n${PROFILE.text}`,
    stderr: '',
  })
  const { bootId } = await sessionState(page)
  await submit(page, 'reboot')
  await waitForReboot(page, bootId)
  await ready(page)
  expect(await runShellCapture(page, `cat ${PROFILE.path} && rm ${PROFILE.path}`)).toEqual({
    code: 0,
    stdout: 'edited\n',
    stderr: '',
  })

  // Start a new document so even an ordinary, unpinned startup sees the deletion.
  await closeSession(page)
  await open(page)
  const reopened = await current(page)
  expect(
    await reopened.evaluate(
      (s, path) => s.runtime.filesystem.stat(path),
      `${HOME}/${PROFILE.path}`,
    ),
  ).toBeUndefined()
})

test('selecting a profile later leaves an existing home and its XDG choice alone', async ({
  page,
}) => {
  await openWithoutProfile(page)
  const setup = [
    `echo 'export XDG_CONFIG_HOME="$HOME/custom"' > ${BASHRC}`,
    'mkdir -p custom/btop',
    'echo mine > custom/btop/btop.conf',
  ]
  expect((await runShellCapture(page, setup.join(' && '))).code).toBe(0)
  await closeSession(page)
  await open(page)
  const read = `echo "$XDG_CONFIG_HOME" && cat "$XDG_CONFIG_HOME/btop/btop.conf" && test ! -e ${CONFIG}`
  expect(await runShellCapture(page, read)).toEqual({
    code: 0,
    stdout: `${HOME}/custom\nmine\n`,
    stderr: '',
  })
})

test.describe('warm home reset', () => {
  test.use({ workspaceProfile: WorkspaceProfile.Warm })

  test('confirmed reset leaves the replacement home empty even with a profile selected', async ({
    page,
  }) => {
    await open(page)
    const owner = await current(page)
    const files = () => owner.evaluate((s, path) => s.runtime.filesystem.listFiles(path), HOME)
    expect((await files()).toSorted()).toEqual([`${HOME}/${BASHRC}`, `${HOME}/${PROFILE.path}`])
    await reset(page)
    await expect(page.getByRole('status')).toContainText('Home reset.')
    await ready(page)
    expect(await files()).toEqual([])
    expect(
      await owner.evaluate((s, path) => s.runtime.filesystem.stat(path), `${HOME}/${CONFIG}`),
    ).toBeUndefined()
  })
})
