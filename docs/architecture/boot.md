# Starting Waffle OS

## Prior art

[systemd-boot](https://www.freedesktop.org/software/systemd/man/latest/systemd-boot.html) accepts an interrupt before starting its default entry. [Limine](https://github.com/Limine-Bootloader/Limine/blob/v12.x/CONFIG.md) distinguishes the remembered entry from a one-time trip to the menu. [v86](https://github.com/copy/v86/blob/3d290f2/src/browser/main.js) displays what its loader reports and hands over on a separate ready event. Waffle already has a selector, a session and a way to report shell readiness. None of those projects can mount this session in the browser. Use the existing components and the browser's module loader.

## Handoff

The [production page](../../src/main.ts) starts automatically. A valid `?shell=desktop` or `?shell=console` takes precedence over the saved choice. The default is Desktop. The inline firmware screen appears immediately. Press F2 or tap **Boot menu** while the shared page loads. Interacting with the selector also stops automatic startup. Opening `?boot=menu` directly waits for a choice without requesting system files.

Automatic startup can request [shared files](owners.md#first-files) after first paint. When the shared page arrives, the loader checks that startup still owns the choice and retires the interrupt before requesting target files. A menu choice can start the page and target imports together. The firmware stays visible until handoff.

- [Console](console.md) starts with `startPage(consoleTarget)`.
- [Desktop](desktop.md) loads the Desktop target and Solid presentation in parallel, then calls `startPage(desktopTarget(desktopPresentation))`. Each import has its own list of required files for update recovery.

[The page](../../src/ui/page.ts) owns the document title, navigation and shell roots. [The host](../../src/ui/page-host.ts) opens the selected stage and imports the session in parallel. It waits for the stage before connecting the session. Only the leading session opens the disk and boots init. Followers display [shared terminals](owners.md#shared-terminals). The first local shell reports [readiness](owners.md#shell-readiness) separately from the kernel.

The [standalone desktop](../preview.md#desktop-without-booting) exercises the presentation with sample clients. It skips this boot path.

## Threat model and non-goals

Treat URL and stored choices as untrusted. Inspect them without saving on an interrupted startup. A late import cannot open a session after another choice wins. Reset still requires confirmation, exclusive ownership and a clean close before navigation. A failed or retained session offers only the actions allowed by recovery. No sample programs, extra runtime, substitute filesystem, simulated progress or new kernel API belongs in firmware.

## Delivery and checks

1. Exercise the shared host with an alternate presentation, including focus, close, disposal, queued input and an unavailable session.
2. Check the built graphs for a single Desktop-only presentation, independent firmware and Console, and no fixture imports. Keep the first-file requests in parallel. Compare the built entry and startup requests with the current boot.
3. Hold real imports in browser tests. Check first paint, F2, touch, mode selection, cancellation, failure and retry, then verify a real shell command, a surviving file and a second tab's lease. Run the repository gates against the integrated desktop.
