# Waffle OS ownership

| Boundary          | Responsibility                                                                                                                                                                                                                                                                                                                                                           |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/session/`    | Owns one runtime, its workspace lease, installed image, launch directory, base environment (`XDG_RUNTIME_DIR`/`WAYLAND_DISPLAY`), Wayland local listener, VFS `readRects` port and lazy display bridge. Keeps the last valid terminal grid and at most one foreground command, PTY and reader. Handles launch, byte I/O, resize, package operations, reset and disposal. |
| `src/compositor/` | Owns the generated Wayland wire tables, protocol server, damage mapper, revision latch, dedicated compositor Worker (`worker.ts`), and page `CompositorHost` (`host.ts`). Never imports `@waffle-os/**`.                                                                                                                                                                 |
| `src/launcher/`   | Runs the temporary prompt and parses literal arguments. Passes only directory and environment changes from `cd`, `export` and `unset` to `session.runForeground`.                                                                                                                                                                                                        |
| `src/terminal/`   | Owns one Ghostty instance, font, theme, focus, prompt extension and subscriptions. Routes bytes to console prompts or the attached guest. Has no runtime handle.                                                                                                                                                                                                         |
| `src/ui/`         | Owns the viewport, boot log, recovery prompts and touch keys. Selects `initialProgram`.                                                                                                                                                                                                                                                                                  |
| Waffle            | Manages files, writer exclusion, launch permissions, processes, signals, termios and the program cache.                                                                                                                                                                                                                                                                  |
| Ghostty           | Parses VT sequences, encodes keys, fits the grid and paints the terminal.                                                                                                                                                                                                                                                                                                |

## Terminal design

Open Ghostty before acquiring the workspace. Keep the view alive across retries and discard the line editor and history when a session stops. Share executable lookup and cancellation with captured commands. A foreground command borrows one fresh PTY until its result settles. Stop input, close the master and join output before prompting again. Moving or hiding the view leaves the session running.

The UI selects the initial program. When a shell ships, select `session.runForeground('/bin/dash', ['-i'])` and remove the launcher, parser and prompt extension. The session supplies the same directory, environment and terminal to either program.

### Threat model and non-goals

Treat input, files and guest output as untrusted. Parse literal arguments with unbash, send output to Ghostty and keep clipboard writes disabled. Require confirmation to reset home. The launcher has no shell evaluation or job control. The runtime owns process groups and signals. Use captured streams to check exact bytes when a guest exits.

### Prior art and verification

[WebVM](https://github.com/leaningtech/webvm) opens directly into a fitted console. Follow [v86](https://github.com/copy/v86) in testing observed console output. Ghostty supplies the terminal and line editor. Test the built site on Chromium, Firefox and WebKit, compare cold transfer and build size, and use captured streams for exact byte checks until the kernel provides a drain barrier.

Only a ready session accepts work. Close and reset stop admission before waiting for cleanup. Waffle holds the exclusive lease on the named OPFS root. Reset removes only `/home/user` and waits for a durable commit and a fresh session before reporting success.

## Touch input and private previews

The UI lays out a scrollable key row on coarse pointers. At normal zoom it fits the existing grid to the visible viewport when a keyboard covers part of the layout. Ghostty still measures the cells. The terminal owns one Ctrl latch per open view and offers modified keys back to Ghostty before the editor or PTY sees them. Paste and composition retain their original input types.

### Threat model and non-goals

The preview trusts a fixed build tree and serves regular files inside its canonical root. Every response carries isolation headers. Mesh controls access. There is no route for uploads or guest filesystem data. Concurrent changes to the staged files are outside this contract.

### Prior art and verification

Use Bun's file responses and HTTP server for the staged build. Vite preview remains the local development command. Follow the [Waffle PTY fixtures](https://github.com/waffle-computer/kernel/blob/6e3bce3a6b5ba618e651fb43f22bf5d6c4fbcf8b/packages/waffle/tests/fixtures/tty-guests.ts) and assemble a test guest with WABT. Verify signal delivery and terminal dimensions in the guest, then check echo and interrupts on its successor. Compare the production build and cold transfer with the previous terminal.

## System image

The build reads the package descriptors, checks the Wasm and archive digests, and hashes the layout and receipts independently of asset URLs. Only the bundled receipts authorize prepared execution. Waffle follows the chosen command path, checks permissions and runs its bytes.

The session publishes an empty image before the first prompt. Four downloads can run at once. Common commands come first. Python and its library publish together after the other downloads settle. A command can wait for an exact catalog path without occupying a PTY or the guest slot.

Each generation under `/.waffle/images` has a completion manifest. The fixed links for `/usr`, `/bin`, `/Lib` and `/cross-build` all pass through `/.waffle/current`. The session syncs the draft and its final name before switching that link. A matching boot reads the manifest and resumes only missing commands. The launcher keeps logical paths across switches.

### Threat model and non-goals

Trust the build, Waffle's exclusive lease and durable receipts. Treat downloads, guest edits and interrupted writes as fallible. Use rooted handles that reject traversal through symlinks. A durable intent identifies unfinished work. Reconcile an uncertain switch before reclaiming space. Preserve unknown entries and stop on unexpected anchors.

An upgrade verifies the previous inventory and hardlinks matching files. Keep edited generations until the user has copied their changes and confirmed removal. Reset validates the selected generation and home ancestors, replaces only `/home/user` and reopens the same image. Neither operation promises offline delivery of the web application.

### Prior art and verification

[OSTree](https://ostreedev.github.io/ostree/atomic-upgrades/) publishes deployments as complete trees. [Nix profiles](https://nix.dev/manual/nix/stable/package-management/profiles.html) switch generations through links. Waffle supplies the durable switch and disk recovery. The Python package verifies and expands its own archive.

Test closed-tab remounts with payload requests blocked, cancelled waits, executable copies, logical directories, interrupted upgrades, quota failures, edit retention and takeover during extraction. Compare cold and warm boots on the same engines.

## Wayland compositor and display

`src/session/wayland.ts` prepares `/run/user/1000` (`0700`, refusing symlinks on every ancestor), binds the exclusive local Unix socket `wayland-0` through `runtime.network().listenLocal`, opens a private `readRects` port from `runtime.filesystem.createReadRectsPort()`, and exposes a lazy `openDisplay()` handle that calls `runtime.display()` only when the first Wayland surface maps pixels. `src/compositor/worker.ts` runs the generated Wayland protocol server in a dedicated ES module worker, reading damaged SHM rectangles over `readRects` without exposing guest shared memory and transferring packed `ArrayBuffer` frames to `CompositorHost`.

`vite.config.ts` disables `singleFileWorkers` while keeping ES worker output so the display worker's lazy GPU replay chunk stays code-split and is never fetched during terminal or SHM sessions.

### Threat model and non-goals

Treat every client socket stream, transferred descriptor, SHM pool size, damage rectangle and commit cadence as untrusted. Enforce per-client object, byte, FD, pool, buffer, surface and frame-callback quotas in `WaylandServer`; fail malformed streams or invalid SHM descriptors with protocol errors without affecting other clients or Ghostty. `CompositorHost` unmaps and disposes every display surface and terminates the compositor worker on session close, reset or workspace takeover.
