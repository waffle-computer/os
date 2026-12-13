# Waffle OS ownership

| Boundary        | Responsibility                                                                                                                                                                                                                                                     |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/session/`  | Owns one runtime, its workspace lease, program collection, launch directory and base environment. Keeps the last valid terminal grid and at most one foreground command, PTY and reader. Handles launch, byte I/O, resize, package operations, reset and disposal. |
| `src/launcher/` | Runs the temporary prompt and parses literal arguments. Passes only directory and environment changes from `cd`, `export` and `unset` to `session.runForeground`.                                                                                                  |
| `src/terminal/` | Owns one Ghostty instance, font, theme, focus, prompt extension and subscriptions. Forwards input only to an attached foreground guest. Has no runtime handle.                                                                                                     |
| `src/ui/`       | Connects the prompt, output and reset controls to `initialProgram`. Owns the viewport, status display, package list, reset confirmation, reconnect and mobile controls. Reads session state directly.                                                              |
| Waffle          | Manages files, writer exclusion, launch permissions, processes, signals, termios and the program cache.                                                                                                                                                            |
| Ghostty         | Parses VT sequences, encodes keys, fits the grid and paints the terminal.                                                                                                                                                                                          |

## Terminal design

The storage entry point already owns boot, takeover and durable reset. Keep those controls and replace the status page with a terminal once registration succeeds. Share executable lookup and cancellation with captured commands. A foreground command borrows one fresh PTY until its result settles. Stop input, close the master and join output before prompting again. Moving or hiding the view leaves the session running.

The UI selects the initial program. When a shell ships, select `session.runForeground('/bin/dash', ['-i'])` and remove the launcher, parser and prompt extension. The session supplies the same directory, environment and terminal to either program.

### Threat model and non-goals

Treat input, files and guest output as untrusted. Parse literal arguments with unbash, send output to Ghostty and use text nodes for status. Keep guest clipboard access off. Require confirmation to reset home. The launcher has no shell evaluation or job control. The runtime owns process groups and signals. Runtime 0.0.179 can drop unread PTY output at exit.

### Prior art and verification

[WebVM](https://github.com/leaningtech/webvm) opens directly into a fitted console. Follow [v86](https://github.com/copy/v86) in testing observed console output. Ghostty supplies the terminal and line editor. This change covers foreground commands and the launcher. Mobile controls follow separately. Test the built site on Chromium, Firefox and WebKit, compare cold transfer and build size, and use captured streams for exact byte checks until the kernel provides a drain barrier.

Only a ready session accepts work. Close and reset stop admission before waiting for cleanup. Waffle holds the exclusive lease on the named OPFS root. Reset removes only `/home/user` and waits for a durable commit and a fresh session before reporting success.

## Touch input and private previews

The UI lays out a scrollable key row on coarse pointers. At normal zoom it fits the existing grid to the visible viewport when a keyboard covers part of the layout. Ghostty still measures the cells. The terminal owns one Ctrl latch per open view and offers modified keys back to Ghostty before the editor or PTY sees them. Paste and composition retain their original input types.

### Threat model and non-goals

The preview trusts a fixed build tree and serves regular files inside its canonical root. Every response carries isolation headers. Mesh controls access. There is no route for uploads or guest filesystem data. Concurrent changes to the staged files are outside this contract.

### Prior art and verification

Use Bun's file responses and HTTP server for the staged build. Vite preview remains the local development command. Follow the [Waffle PTY fixtures](https://github.com/waffle-computer/kernel/blob/6e3bce3a6b5ba618e651fb43f22bf5d6c4fbcf8b/packages/waffle/tests/fixtures/tty-guests.ts) and assemble a test guest with WABT. Verify signal delivery and terminal dimensions in the guest, then check echo and interrupts on its successor. Compare the production build and cold transfer with the previous terminal.
