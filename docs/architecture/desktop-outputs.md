# Browser desktops and phone cards

Approved · 27 December 2026

## Prior art

[Dockview](https://github.com/mathuo/dockview/blob/8ba68e5290387df7872c9d1fc03d2dd2d1ef60cf/packages/dockview-core/src/popoutWindow.ts) handles blocked popups at the point of opening and [returns panels on close](https://dockview.dev/docs/core/events/). Keep that behavior. Both Dockview and its [Solid port](https://github.com/arminmajerie/dockview-solid-port) would add another layout manager. The small [multipleWindow3dScene](https://github.com/bgstaal/multipleWindow3dScene/blob/a99ecb8a865a169864107ccac8b233faf4333582/WindowManager.js) shares window metadata through storage. Waffle already owns each live document, so it can check the actual document and mount before moving a terminal. Follow [browser activation rules](https://developer.mozilla.org/en-US/docs/Web/API/Window/open) and use the existing Settings controls for one selected card style.

## Ownership and changes

The [stock presenter](../../src/ui/shell/desktop-mode.ts) connects two host features that the Solid presenter omitted. Restore them in two slices.

1. Read the phone picker style from `WmViews`. Offer Stacked, Side by side and Overlapping in Desktop settings and commands while the output shows one app at a time. Keep the current overview open beneath the command bar. Apply the choice to the live picker and notify the [Desktop target](../../src/ui/desktop.ts) through its preference callback. Remove desktop layout choices from the phone controls. Keep one storage key.
2. Give each live Solid presentation a [DesktopWindows](../../src/ui/shell/desktop-windows.ts) group. Open a window from the Waffle menu during the original click. Derive navigation and moves from the attached outputs and the selected terminal's `DesktopChoices`. Keep the compact top bar. Scope workspace actions and shortcuts to their document. The popup borrows the existing WM, settings and terminal service. Closing it, switching to phone presentation or retiring the view releases its controls. [DesktopOutputs](../../src/ui/shell/outputs.ts) and [TerminalTransfers](../../src/ui/terminal-transfer.ts) already recover the clients and focus.

### Taskbar recovery

A returning terminal can replace a placeholder after Main has drawn its frame. Wayland can register its new surface just as late. Let the mount registry in `WmViews` notify the presentation when a registration changes. The taskbar then captures a fresh target on that output, while an open menu keeps its original target. Test both delayed registrations with the same frame object before and after the swap. The first click must minimize the returned window and the second must restore it.

## Threat model & non-goals

Only a live windowed host may open another desktop. Only an active local boot may create terminals. Followers may move a granted terminal. A blocked popup gets a fresh Retry gesture. Refuse stale mounts and replaced documents, and keep input under the host lock and confirmation rules. Never boot a child session or inject scripts into the child. Leave app and Wayland transfer eligibility, guest protocols, screen placement and the terminal renderer unchanged. The standalone desktop can style cards but has no host for browser desktops.

## Verification

Run the [repository checks](../../AGENTS.md#verification-map) and repeat focused tests. Exercise both presenters, real popup creation, blocked retry, independent layouts, movement without pointer coordinates, cross-window drag, focus, follower permissions and return on close. Check the open phone picker, all three geometries, ordering and the saved selection after reload. Keep the existing pixel and shell identity assertions. Record any release or boot blockers separately from component results. No rendering or transfer hot path changes are planned.
