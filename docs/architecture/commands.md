# Desktop commands

In Floating layout, run this in Terminal 1 to put Files on the left, return focus to the terminal, and place it on the right.

```sh
open -a Files && waffle window focus && waffle window place Files left-half && waffle window place right-half
waffle theme nord
```

Use `waffle list` for window IDs, focus, desktops, the layout of each output, and available apps. A unique app name works in place of an ID. Use `waffle help` to see the registered commands, their arguments, and examples.

## Prior art

[VS Code](https://code.visualstudio.com/api/extension-guides/command) ties a registered command to a disposable owner. [niri](https://github.com/niri-wm/niri/blob/87b894424e1e190517690de099542679a0eddb97/niri-ipc/src/lib.rs) gives scripts window IDs and structured responses. Waffle already has a window planner and a host socket. It needs neither a second layout engine nor a second transport. The typed declaration keeps help and validation next to each action. A separate CLI framework would still need the same declarations for trusted controls and the same lifetime checks.

## Who can change the desktop

[DesktopStage](../../src/ui/desktop-stage.ts) owns one [catalogue](../../src/commands/catalogue.ts) for a boot. Child outputs share it. Replacing the controls disposes their registrations and preserves the IDs of surviving windows. A registration claims its command name and aliases together. Capturing an action never gives it permission to invoke a later registration with the same name.

The window manager keeps its shortcut labels, drag samples, and layout rules. It sends focus and final placement through the catalogue. A gesture that selects a workspace and focuses a window still takes one engine run. Settings checks the pending selection as it writes to storage. The app that opens a path owns the actual read. Files handles implicit paths by default. A trusted host can select Files or Editor with `fileHandler`. An explicit `-a` bypasses that choice.

The [session](../../src/session/host-control.ts) accepts `waffle`, `open`, and `xdg-open` from the existing host socket. It supplies the peer PID from the connection. [Parent lookup](../../src/session/terminals/peer-terminal.ts) finds the nearest tracked login shell, even across a detached session or nested PTY. Omitting a window targets that shell's live terminal. Without a match the caller must name a window.

## Results

Each call stands alone. With `--json`, one line on stdout reports success or failure. A change includes the prior and applied values when the owner can read both. A successful no-op returns `changed: false`. Plain failures go to stderr. The exit status is 0 for success, 1 for refusal or failure, and 2 for invalid arguments.

## Threat model and non-goals

Guest programs can change the desktop without a prompt. The host shows the source and action. **Stop** cancels pending requests and rejects new automation until **Resume**. It leaves running processes and manual controls available. Locking or replacing the presentation retires pending guest calls. Followers have no local guest command port.

Treat titles, app IDs, arguments, and the working directory as untrusted. Only host window kinds can identify built-in apps. A relative path must resolve inside Home, and [the rooted filesystem](../../src/session/home/files.ts) enforces confinement. Opening a path never interpolates it into shell input, follows a web link, or runs a program. The catalogue grants no approval, unlock, or power controls. Existing package cleanup and reset keep their host prompts. These checks do not limit what a guest program can write through its own filesystem access.

## Verification

The [Bash tests](../../tests/e2e/desktop-commands.spec.ts) compare returned rectangles with visible windows and exercise detached processes, quoted paths, Stop, and lock. The [bundle tests](../../tests/unit/update-graph.test.ts) check that the CLI and peer lookup stay out of startup.
