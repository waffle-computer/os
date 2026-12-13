# Waffle OS ownership

| Boundary        | Responsibility                                                                                                                                                                                                                                                     |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/session/`  | Owns one runtime, its workspace lease, program collection, launch directory and base environment. Keeps the last valid terminal grid and at most one foreground command, PTY and reader. Handles launch, byte I/O, resize, package operations, reset and disposal. |
| `src/launcher/` | Runs the temporary prompt and parses literal arguments. Passes only directory and environment changes from `cd`, `export` and `unset` to `session.runForeground`.                                                                                                  |
| `src/terminal/` | Owns one Ghostty instance, font, theme, focus, prompt extension and subscriptions. Routes bytes to console prompts or the attached guest. Has no runtime handle.                                                                                                   |
| `src/ui/`       | Owns the viewport, boot log, recovery prompts and touch keys. Selects `initialProgram`.                                                                                                                                                                            |
| Waffle          | Manages files, writer exclusion, launch permissions, processes, signals, termios and the program cache.                                                                                                                                                            |
| Ghostty         | Parses VT sequences, encodes keys, fits the grid and paints the terminal.                                                                                                                                                                                          |

## Terminal design

Open Ghostty before acquiring the workspace. Keep the view alive across retries and discard the line editor and history when a session stops. Share executable lookup and cancellation with captured commands. A foreground command borrows one fresh PTY until its result settles. Stop input, close the master and join output before prompting again. Moving or hiding the view leaves the session running.

The UI selects the initial program. When a shell ships, select `session.runForeground('/bin/dash', ['-i'])` and remove the launcher, parser and prompt extension. The session supplies the same directory, environment and terminal to either program.

### Threat model and non-goals

Treat input, files and guest output as untrusted. Parse literal arguments with unbash, send output to Ghostty and keep clipboard writes disabled. Require confirmation to reset home. The launcher has no shell evaluation or job control. The runtime owns process groups and signals. Runtime 0.0.179 can drop unread PTY output at exit.

### Prior art and verification

[WebVM](https://github.com/leaningtech/webvm) opens directly into a fitted console. Follow [v86](https://github.com/copy/v86) in testing observed console output. Ghostty supplies the terminal and line editor. Test the built site on Chromium, Firefox and WebKit, compare cold transfer and build size, and use captured streams for exact byte checks until the kernel provides a drain barrier.

Only a ready session accepts work. Close and reset stop admission before waiting for cleanup. Waffle holds the exclusive lease on the named OPFS root. Reset removes only `/home/user` and waits for a durable commit and a fresh session before reporting success.

## Touch input and private previews

The UI lays out a scrollable key row on coarse pointers. At normal zoom it fits the existing grid to the visible viewport when a keyboard covers part of the layout. Ghostty still measures the cells. The terminal owns one Ctrl latch per open view and offers modified keys back to Ghostty before the editor or PTY sees them. Paste and composition retain their original input types.

### Threat model and non-goals

The preview trusts a fixed build tree and serves regular files inside its canonical root. Every response carries isolation headers. Mesh controls access. There is no route for uploads or guest filesystem data. Concurrent changes to the staged files are outside this contract.

### Prior art and verification

Use Bun's file responses and HTTP server for the staged build. Vite preview remains the local development command. Follow the [Waffle PTY fixtures](https://github.com/waffle-computer/kernel/blob/6e3bce3a6b5ba618e651fb43f22bf5d6c4fbcf8b/packages/waffle/tests/fixtures/tty-guests.ts) and assemble a test guest with WABT. Verify signal delivery and terminal dimensions in the guest, then check echo and interrupts on its successor. Compare the production build and cold transfer with the previous terminal.

## Console boot

Boot used to wait for every program download. Finish boot when Waffle has mounted the workspace and registered the programs. The UI times the four completed steps and prints the waffle and prompt. Remove the progress row and its interrupt handler. Only `status` prints the loaded count and whether a pass is running.

The session starts one optional warmup after publishing readiness. Explicit preload calls join that pass or start one with their own options when idle. Four workers visit common commands first and Python last. Foreground commands go straight to Waffle, which shares a load across callers and aliases. Keep the browser cache for hashed files and revalidate the shell. Missing assets must return an uncached error.

### Threat model and non-goals

A stalled or failed payload must leave unrelated commands, saving and handoff available. Stop scheduling loads on reset, close or ownership loss. Waffle cancels ordinary Wasm requests at disposal. Use the Python package's source option for a cancellable interpreter request and its disposal hook to stop standard library downloads before the runtime waits for them. Ignore late results from a retired image and keep Waffle's disposal and durable reset barriers. Failed handles remain available for retry. Offline boot, a second cache and changes to shell syntax are out of scope.

### Prior art, slices and verification

[WebVM](https://github.com/leaningtech/webvm/blob/main/src/lib/WebVM.svelte) opens its terminal on mount. Keep Ghostty and use Waffle's program handles with AbortSignal. Follow [v86's reboot test](https://github.com/copy/v86/blob/master/tests/api/reboot.js) by checking the prompt and command output across boots.

First test session readiness, shared loads and cancellation. Then test the built console with a held download in Chromium, Firefox and WebKit. Verify lazy startup, retries, cache headers and command execution after warmup without new payload requests. Compare cold transfer through readiness and total build size with main.
