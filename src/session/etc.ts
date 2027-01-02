import type { EntryCondition, RootedFilesystem, RuntimeFilesystem } from '@waffle-os/runtime'
import { Mode } from './catalog'
import { conflict, encode, Kind, owned, rooted, stat, sync } from './disk'
import {
  BOLD_INDEX,
  DIRECTORY_STYLE,
  ERROR_MARK,
  INPUT_MARK,
  PROMPT_MARK,
  PromptColor,
} from './terminals/prompt'
import { HOME } from './storage'

const VISIBLE = 'visible'
export const ETC_DIR = 'etc'
const ETC_DRAFT = `${ETC_DIR}/.draft`
export const DEFAULT_SHELL = '/bin/bash'
export const DEFAULT_PATH = '/usr/bin:/bin:/usr/sbin:/sbin'
export const DEFAULT_TERM = 'xterm-256color'
export const WAYLAND_RUNTIME_DIR = '/run/user/1000'
export const WAYLAND_SOCKET_NAME = 'wayland-0'
/**
 * `infocmp -C xterm-256color` without `mm` and `mo`, which set a mode Ghostty lacks (1034). The
 * last row restores two capabilities readline reads that the conversion drops: End and the erase
 * of the scrollback. Entries must stay under termcap's 1023 bytes.
 */
export const DEFAULT_TERMCAP = [
  String.raw`xterm-256color|xterm:`,
  String.raw`am:bs:km:mi:ms:xn:co#80:it#8:li#24:AL=\E[%dL:DC=\E[%dP:DL=\E[%dM:DO=\E[%dB:`,
  String.raw`IC=\E[%d@:K1=\EOw:K2=\EOu:K3=\EOy:K4=\EOq:K5=\EOs:LE=\E[%dD:RI=\E[%dC:`,
  String.raw`SF=\E[%dS:SR=\E[%dT:UP=\E[%dA:ae=\E(B:al=\E[L:as=\E(0:bl=^G:bt=\E[Z:cd=\E[J:`,
  String.raw`ce=\E[K:cl=\E[H\E[2J:cm=\E[%i%d;%dH:cr=\r:cs=\E[%i%d;%dr:ct=\E[3g:dc=\E[P:`,
  String.raw`dl=\E[M:do=\n:ec=\E[%dX:ei=\E[4l:ho=\E[H:im=\E[4h:is=\E[!p\E[?3;4l\E[4l\E>:`,
  String.raw`k1=\EOP:k2=\EOQ:k3=\EOR:k4=\EOS:k5=\E[15~:k6=\E[17~:k7=\E[18~:k8=\E[19~:`,
  String.raw`k9=\E[20~:kD=\E[3~:kI=\E[2~:kN=\E[6~:kP=\E[5~:kb=\177:kd=\EOB:ke=\E[?1l\E>:`,
  String.raw`kh=\EOH:kl=\EOD:kr=\EOC:ks=\E[?1h\E=:ku=\EOA:le=^H:mb=\E[5m:md=\E[1m:me=\E[0m:`,
  String.raw`mh=\E[2m:mr=\E[7m:nd=\E[C:nw=\EE:rc=\E8:sc=\E7:se=\E[27m:sf=\n:so=\E[7m:`,
  String.raw`sr=\EM:st=\EH:ta=^I:te=\E[?1049l\E[23;0;0t:ti=\E[?1049h\E[22;0;0t:ue=\E[24m:`,
  String.raw`up=\E[A:us=\E[4m:vb=\E[?5h\E[?5l:ve=\E[?12l\E[?25h:vi=\E[?25l:vs=\E[?12;25h:`,
  String.raw`@7=\EOF:E3=\E[3J:`,
].join('')
export const DEFAULT_TERMCAP_TOML = DEFAULT_TERMCAP.replaceAll('\\', '\\\\')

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
  'LANG = "C.UTF-8"',
  `TERM = "${DEFAULT_TERM}"`,
  `TERMCAP = "${DEFAULT_TERMCAP_TOML}"`,
  '',
].join('\n')

const DESKTOP_INIT_TOML =
  DEFAULT_INIT_TOML +
  [
    `XDG_RUNTIME_DIR = "${WAYLAND_RUNTIME_DIR}"`,
    `WAYLAND_DISPLAY = "${WAYLAND_SOCKET_NAME}"`,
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

// An exported prompt can reach bash --norc without the startup file's variables.
const FOLDER = '${__waffle_dir-"\\w"}'
const MARK = '${__waffle_marks[!!$?]-' + INPUT_MARK + '}'
const COLOR = '${__waffle_colors[!!$?]-' + PromptColor.Success + '}'

/** A reload ends bash before it saves its history, so the history is saved at every prompt. */
const DEFAULT_BASHRC = [
  'case "$-" in',
  '  *i*)',
  '    # OSC 133 marks where a prompt, its command and the output start, for jumping between prompts.',
  '    # Keep the editable line in Readline. Only the default prompt asks for Git details.',
  `    __waffle_marks=('${INPUT_MARK}' '${ERROR_MARK}')`,
  `    __waffle_colors=(${PromptColor.Success} ${PromptColor.Failure})`,
  '    if [[ ${PS1@a} != *x* ]]; then',
  String.raw`      PS1='\[\e]133;P;k=i\a\e[${DIRECTORY_STYLE}\]${FOLDER} \[\e[${BOLD_INDEX}${COLOR}m\]${MARK}\[\e[0m\e]133;B\a\] '`,
  '    fi',
  String.raw`    PS0='\e]133;C\a'`,
  '    shopt -s histappend',
  '    # Mark startup even if the user replaces PROMPT_COMMAND. Keep redirected stderr clean.',
  String.raw`    [ ! -t 2 ] || printf '\e]133;A;redraw=0\a\e]133;C\a' >&2`,
  '    __waffle_prompt() {',
  '      [[ $PS1 == *"__waffle_marks["* ]] || return 0',
  String.raw`      local full='\w' parent`,
  '      local dir=${full@P}',
  '      if [[ $dir == ?*/*/* ]]; then',
  '        parent=${dir%/*}',
  '        dir="…/${parent##*/}/${dir##*/}"',
  '      fi',
  '      __waffle_dir=$dir',
  String.raw`      printf '\e]${PROMPT_MARK}%s\a\n' "${'${PWD@Q}'}" >&2`,
  '    }',
  String.raw`    [[ -v PROMPT_COMMAND ]] || PROMPT_COMMAND='history -a; __waffle_prompt; printf "\e]133;A;redraw=0\a" >&2'`,
  '    ;;',
  'esac',
  '',
].join('\n')

/** xterm's modifier parameter: 2 is Shift, 16 is Shift, Alt, Ctrl and Command together. */
const FIRST_MODIFIER = 2
const LAST_MODIFIER = 16

/** Enter with Alt alone arrives as Escape and Enter; every other modifier has its own sequence. */
const MODIFIED_ENTER = ['\\e\\C-m'].concat(
  Array.from(
    { length: LAST_MODIFIER - FIRST_MODIFIER + 1 },
    (_, index) => `\\e[27;${FIRST_MODIFIER + index};13~`,
  ),
)

/** A key bash has no use for, such as Shift+Up, does nothing instead of typing its last letter. */
const IGNORE_UNBOUND_KEYS = String.raw`"\e[": skip-csi-sequence`

const READLINE_KEYMAPS = ['vi-insert', 'vi-command', 'emacs']

/** Bindings go into the keymap set last, so end on the one a file that includes this one had. */
const RESTORE_KEYMAP = ['$if mode=vi', 'set keymap vi-insert', '$endif']

const DEFAULT_INPUTRC = [
  '# Enter held with a modifier runs the line, like Enter alone. Keys nothing uses are ignored.',
]
  .concat(
    READLINE_KEYMAPS.flatMap((keymap) =>
      [`set keymap ${keymap}`, IGNORE_UNBOUND_KEYS].concat(
        MODIFIED_ENTER.map((sequence) => `"${sequence}": accept-line`),
      ),
    ),
    RESTORE_KEYMAP,
    '',
  )
  .join('\n')

function welcome(desktop: boolean) {
  const highlight = (text: string) => `\x1b[${DIRECTORY_STYLE}${text}\x1b[0m`
  return [
    highlight('Welcome to Waffle OS'),
    desktop
      ? 'Open apps from the command bar.\nBrowse your home in Files.'
      : '~ is your home in this browser.',
    'Write and run Bash or Python.',
    `Run ${highlight('pkg list')} to see programs.`,
    `Type ${highlight('status')} for system commands.`,
    '',
  ].join('\n')
}

const DEFAULT_PASSWD = [
  'root:x:0:0:root:/root:/bin/sh',
  `user:x:1000:1000:Waffle User:${HOME}:${DEFAULT_SHELL}`,
  '',
].join('\n')

const DEFAULT_GROUP = ['root:x:0:', 'user:x:1000:', ''].join('\n')

const DEFAULT_HOSTNAME = 'localhost\n'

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

function buildEtcFiles(release: string, desktop: boolean): readonly (readonly [string, string])[] {
  return [
    [`${ETC_DIR}/init.toml`, desktop ? DESKTOP_INIT_TOML : DEFAULT_INIT_TOML],
    [`${ETC_DIR}/profile`, DEFAULT_PROFILE],
    [`${ETC_DIR}/bashrc`, DEFAULT_BASHRC],
    [`${ETC_DIR}/inputrc`, DEFAULT_INPUTRC],
    [`${ETC_DIR}/motd`, welcome(desktop)],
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

async function replacementCondition(
  root: RootedFilesystem,
  path: string,
  bytes: Uint8Array,
): Promise<EntryCondition | undefined> {
  const entry = await stat(root, path)
  if (!entry) return { exclusive: true }
  // The user cannot change root's files, but can put an `/etc` of their own in place of root's.
  if (!owned(entry, entry.kind)) return
  if (entry.kind === Kind.Directory) throw conflict(path)
  if (owned(entry, Kind.File, Mode.Data)) {
    const current = (await root.readFile(path)).bytes
    if (current.length === bytes.length && current.every((byte, index) => byte === bytes[index]))
      return
  }
  return { ifVersion: entry.version }
}

// Only an interrupted boot's fixed, root-owned draft is safe to reclaim.
async function clearInterruptedDraft(root: RootedFilesystem) {
  const draft = await stat(root, ETC_DRAFT)
  if (!draft) return
  if (owned(draft, Kind.File, Mode.Data)) await root.unlink(ETC_DRAFT, { ifVersion: draft.version })
}

/**
 * Give `/etc` this release's default files, replacing any that boot wrote before and that differ.
 * Boot writes as root and programs run as the user, so a file root does not own is the user's and
 * stays, as does every other file in `/etc`. Rejects symlinks on `/etc` via rooted handle.
 */
export async function writeEtc(
  fs: Pick<RuntimeFilesystem, 'root'>,
  release: string,
  signal: AbortSignal,
  desktop = false,
): Promise<void> {
  await rooted(fs, async (root) => {
    signal.throwIfAborted()
    let modified = await ensureEtcDir(root)
    for (const [path, content] of buildEtcFiles(release, desktop)) {
      signal.throwIfAborted()
      const bytes = encode(content)
      const condition = await replacementCondition(root, path, bytes)
      if (!condition) continue
      if (!modified) await clearInterruptedDraft(root)
      signal.throwIfAborted()
      await root.replaceFile(path, bytes, {
        operation: crypto.randomUUID(),
        durability: VISIBLE,
        mode: Mode.Data,
        ...condition,
      })
      modified = true
    }
    if (modified) await sync(root)
  })
}
