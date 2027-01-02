# Starting and ending a shared terminal

A late mirror of `btop` can miss the switch to the alternate screen and erase the shell's primary screen on exit. Console and Desktop need the parser state at the first unread byte, both on join and after a gap.

## Prior art

[zmx](https://github.com/neurosnap/zmx/blob/ee04cbf6b49cddce663feda6709a7afa4ef99b87/src/loop.zig#L1055-L1079) restores terminal state on attach. Use Ghostty's native snapshot to carry both screens, scrollback, modes and unfinished input. Follow [avt's restore comparison](https://github.com/asciinema/avt/blob/eb5a8f47a23d929fdf7d0e942923052eac38ef04/examples/dump_restore.rs) by feeding the same remaining bytes to both parsers. Like [xterm.js FitAddon](https://github.com/xtermjs/xterm.js/blob/196f7bca6f8c60137c8ee7dbfdbb7859c5b2fe7b/addons/addon-fit/src/FitAddon.ts#L47-L94), separate measurement from resize. Waffle decides which proposed size the PTY uses.

## One ordered stream

[Ghostty](../../src/terminal/terminal.ts) measures each view and proposes a size. Moving a window keeps its parser. Waffle applies the last typist's size and restores the previous size when that typist leaves. Only effective sizes change the shared grid.

On the leader, [LocalTerminalOutput](../../src/session/terminals/local-terminal-output.ts) registers the size listener before the first resize or read. Each local attachment starts at byte zero, generation zero and 80 × 24. Parse up to each raw byte offset, apply every size there in generation order, then continue. Even identical dimensions can advance the generation.

The [checkpoint provider](../../src/session/terminal-io.ts) captures the live parser, acknowledged offset, grid and generation together between writes. An idle read cannot block capture or a due size. Retry deferred capture only after parser progress. Decline oversized state without truncating it. Only the kernel chooses a fallback.

## When typing is safe

[TerminalReplay](../../src/session/terminals/terminal-replay.ts) uses one reader per grant. Each join or gap starts a fresh parser. A frame with `state` restores a checkpoint. An `isCut` frame starts blank at its grid and can lose history and modes. Either start discards pending typing and closes input. Subsequent frames must continue at the next byte with the same or next generation.

Every `TerminalFrame` carries `readonly isCurrent: boolean`. It is true only on the last frame of each answer. Apply each grid before writing its bytes once, starting with the first frame. For `isCurrent: false`, continue as soon as the [display](../../src/session/terminal-display.ts) acknowledges parsing. After every start, withhold input until it acknowledges the first `isCurrent: true` frame, including any resize and empty write. An idle start can itself be current. Ordinary output keeps input open. Never infer readiness from lengths, polling or elapsed time.

Only the selected Console grant or focused Desktop terminal can send typing. Only the leader sends replies, including focus reports. A synchronized output hold carries no previous picture. The [view](../../src/terminal/view.ts) stays covered until the parser catches up and Ghostty submits a safe frame. Reading never waits for paint.

## Ending a grant

Omitting an ended terminal from the leader's grant list withdraws access. [TerminalShares](../../src/session/terminals/terminal-shares.ts) keeps it in every ongoing grant list until `SharedTerminal.settled` resolves, then removes and releases it. Console waits for settlement before automatic power-off. This promise never rejects. At EOF it resolves immediately if there are no viewers. Otherwise it waits until every viewer has queued the final frames, left or timed out after ten seconds. A viewer can still be parsing those frames when the promise resolves. A timed-out viewer receives `EACCES`.

- **Natural EOF.** When a grant leaves the viewer's list, [TerminalMirrors](../../src/session/terminal-mirrors.ts) stops input immediately. The stream still delivers accepted frames and closes, possibly without any frames. Removal alone never cancels the reader or aborts the display. After the last write and clean EOF, the reader calls the optional `MirrorDisplay.finish(signal)` once for the active parser. A visible mirror asks Ghostty to submit the current picture and gives the browser a chance to paint before removing it. Hidden and covered terminals skip this step. A display must end the wait when the signal aborts.
- **Stream failure.** Revocation or changed rights cause `EACCES`. Leader loss causes `EPIPE`. Both discard unread frames and end further reads. Use the same reader's `closed` rejection to abort the parser immediately, even if a read just resolved or a display write is suspended.
- **Local teardown.** An explicit close or disconnect closes the stream. The view can cancel immediately when it retires. Late work cannot act on a replacement grant, even with the same ID.

## Threat model and non-goals

Checkpoints contain private terminal history. Transfer them only through the live writable grant. Keep them out of metadata, storage and diagnostics. Match the [binding and Wasm digest](../../scripts/terminal-format.ts) before decoding and check the restored grid. Invalid state or discontinuous output ends that copy. Guest bytes, including reset sequences, cannot signal a new start. Keep clipboard writes disabled. This design provides no cross-build migration, recovery of discarded history or application-specific repair.

## Delivery and verification

The [pinned runtime](../../package.json) supplies both `isCurrent` and `settled`. The [two-tab test](../../tests/e2e/mirror.spec.ts) holds the viewer behind an exiting shell, checks that its last line reaches the screen and types into the surviving shell.

1. Check [capture ordering](../../tests/unit/terminal-position-capture.test.ts), split input, repeated sizes at one offset and [first-shell adoption](../../tests/unit/first-shell-display.test.ts). Compare solo throughput and key latency with the previous build. Verify zero captures without viewers.
2. Exercise [admission](../../tests/unit/terminal-frame-admission.test.ts) and [final delivery](../../tests/unit/session-mirror-end.test.ts) on both stages. Include empty resizes, regrant, revocation during a write, settlement with slow viewers, transfer and promotion. Verify one reply and no stale input.
3. Compare [late join and lost history](../../tests/e2e/console-replay.spec.ts) with uninterrupted Bash and `btop` through exit, resize and reflow. Check intentional black cells and the restored primary screen. Measure checkpoint bytes, memory, time to input and first safe paint separately.
