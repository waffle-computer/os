import type { RootedFilesystem, RuntimeFilesystem } from '@waffle-os/runtime'
import { Mode } from './catalog'
import { conflict, encode, Kind, rooted, stat, sync, write } from './disk'
import { HOME } from './storage'

export const ETC_DIR = 'etc'
export const DEMO_BIN_DIR = '/run/waffle-demos'
export const DEFAULT_SHELL = '/bin/bash'
export const DEFAULT_PATH = `/usr/bin:/bin:/sbin:${DEMO_BIN_DIR}`
export const DEFAULT_TERM = 'xterm-256color'
export const DEFAULT_TERMCAP_TOML =
  'xterm-256color|xterm:co#80:li#24:am:ce=\\\\E[K:up=\\\\E[A:le=^H:cl=\\\\E[H\\\\E[2J:'

export const DEFAULT_INIT_TOML = [
  '# Waffle OS init configuration',
  'version = 1',
  'shutdown_timeout_ms = 2000',
  '',
  '[console]',
  `command = ["${DEFAULT_SHELL}", "--login"]`,
  `cwd = "${HOME}"`,
  'respawn = false',
  'motd = "/etc/motd"',
  '',
  '[env]',
  `PATH = "${DEFAULT_PATH}"`,
  `HOME = "${HOME}"`,
  `SHELL = "${DEFAULT_SHELL}"`,
  `TERM = "${DEFAULT_TERM}"`,
  `TERMCAP = "${DEFAULT_TERMCAP_TOML}"`,
  'XDG_RUNTIME_DIR = "/run/user/1000"',
  'WAYLAND_DISPLAY = "wayland-0"',
  '',
].join('\n')

const DEFAULT_PROFILE = [
  'export HISTFILE="$HOME/.bash_history"',
  'export HISTSIZE=1000',
  'export HISTFILESIZE=2000',
  'if [ -n "${BASH_VERSION-}" ]; then',
  '  if [ -r /etc/bashrc ]; then',
  '    . /etc/bashrc',
  '  fi',
  '  if [ -r "$HOME/.bashrc" ]; then',
  '    . "$HOME/.bashrc"',
  '  fi',
  'fi',
  '',
].join('\n')

const DEFAULT_BASHRC = [
  'case "$-" in',
  '  *i*)',
  String.raw`    PS1='\[\e[36m\]\w\[\e[0m\] \[\e[90m\]\$\[\e[0m\] '`,
  '    ;;',
  'esac',
  '',
].join('\n')

const DEFAULT_MOTD = [
  'Waffle OS (wasm32-wasi)',
  'Commands: pkg list, pkg install NAME, pkg clean, status, save, sync, reboot, poweroff, reset',
  '',
].join('\n')

const DEFAULT_PASSWD = [
  'root:x:0:0:root:/root:/bin/sh',
  `user:x:1000:1000:Waffle User:${HOME}:${DEFAULT_SHELL}`,
  '',
].join('\n')

const DEFAULT_GROUP = ['root:x:0:', 'user:x:1000:', ''].join('\n')

const DEFAULT_HOSTNAME = 'waffle\n'

function buildOsRelease(release: string): string {
  const safeRelease = release.replace(/["\\\n\r]/g, '')
  return [
    'NAME="Waffle OS"',
    'ID=waffle',
    `VERSION_ID="${safeRelease}"`,
    `PRETTY_NAME="Waffle OS (${safeRelease})"`,
    '',
  ].join('\n')
}

export function buildEtcFiles(release: string): readonly (readonly [string, string])[] {
  return [
    [`${ETC_DIR}/init.toml`, DEFAULT_INIT_TOML],
    [`${ETC_DIR}/profile`, DEFAULT_PROFILE],
    [`${ETC_DIR}/bashrc`, DEFAULT_BASHRC],
    [`${ETC_DIR}/motd`, DEFAULT_MOTD],
    [`${ETC_DIR}/passwd`, DEFAULT_PASSWD],
    [`${ETC_DIR}/group`, DEFAULT_GROUP],
    [`${ETC_DIR}/hostname`, DEFAULT_HOSTNAME],
    [`${ETC_DIR}/os-release`, buildOsRelease(release)],
  ]
}

async function ensureEtcDir(root: RootedFilesystem): Promise<boolean> {
  const existing = await stat(root, ETC_DIR)
  if (!existing) {
    await root.mkdir(ETC_DIR, { mode: Mode.Executable })
    return true
  }
  if (existing.kind !== Kind.Directory) throw conflict(ETC_DIR)
  return false
}

/**
 * Seed default `/etc/*` configuration files when missing.
 * Rejects symlinks on `/etc` via rooted handle and never overwrites user edits.
 */
export async function seedEtc(
  fs: Pick<RuntimeFilesystem, 'root'>,
  release: string,
  signal: AbortSignal,
): Promise<void> {
  await rooted(fs, async (root) => {
    signal.throwIfAborted()
    let modified = await ensureEtcDir(root)
    for (const [path, content] of buildEtcFiles(release)) {
      signal.throwIfAborted()
      if (await stat(root, path)) continue
      await write(root, path, encode(content), Mode.Data, signal)
      modified = true
    }
    if (modified) await sync(root)
  })
}
