# Starting the desktop

## Prior art

[systemd-boot](https://www.freedesktop.org/software/systemd/man/latest/systemd-boot.html) accepts an interrupt before starting its default entry. [Limine](https://github.com/Limine-Bootloader/Limine/blob/v12.x/CONFIG.md) distinguishes the remembered entry from a one-time trip to the menu. [v86](https://github.com/copy/v86/blob/3d290f2/src/browser/main.js) displays what its loader reports and hands over on a separate ready event. Waffle already has a selector, a session and a way to report shell readiness. None of those projects can mount this session in the browser. Use the existing components and the browser's module loader.

## Handoff

The production page currently hides POST for 120 ms. Its default target is already Desktop, but the page builds the stock controls and the Solid fixture starts a separate machine. Remove the reveal timers. Paint the inline firmware frame immediately. Load the selected UI while firmware offers the same target list as F2. The first interaction stops automatic startup. An explicit boot menu waits for a choice and starts no system downloads. A normal start has no countdown.

The page loads the shared host and, for Desktop only, the Solid presentation. Give the presentation its own list of required files for update recovery. Retire firmware input before starting the host. The host lends the presentation its stage, window manager, terminal appearance and scoped commands. Its binding still presents the output once and owns prompts and touch keys. Console and embedders keep their own controls.

Only the session opens the disk and starts init. The page shows progress from the current operation and the session's status. A ready kernel admits the first terminal. Its shell reports readiness independently. Following, waits, shutdown and failures keep their native status and recovery controls.

## Threat model and non-goals

Treat URL and stored choices as untrusted. Inspect them without saving on an interrupted startup. A late import cannot open a session after another choice wins. Reset still requires confirmation, exclusive ownership and a clean close before navigation. A failed or retained session offers only the actions allowed by recovery. No sample programs, extra runtime, substitute filesystem, simulated progress or new kernel API belongs in firmware.

## Delivery and checks

1. Exercise the shared host with an alternate presentation, including focus, close, disposal, queued input and an unavailable session.
2. Check the built graphs for a single Desktop-only presentation, independent firmware and Console, and no fixture imports. Keep the first-file requests in parallel. Compare the built entry and startup requests with the current boot.
3. Hold real imports in browser tests. Check first paint, F2, touch, mode selection, cancellation, failure and retry, then verify a real shell command, a surviving file and a second tab's lease. Run the repository gates against the integrated desktop.
