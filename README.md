# Waffle OS

Waffle OS opens a persistent browser workspace on the [Waffle kernel](https://github.com/waffle-computer/kernel).

This source requires a runtime with host interface 11 and a matching schema 6 program catalog. Check the runtime and program pins before building. Earlier releases cannot run this image.

```sh
bun install --frozen-lockfile
bun run dev
```

Open the local URL in its own tab. Remote hosts need HTTPS and cross-origin isolation. Files live in this browser's origin-private storage. Clearing site data in your browser or DevTools removes those files. If Waffle OS is still open, choose **Start fresh** to reload and open the new workspace.

If the browser cannot open storage, your files may still be there. Close the site's tabs and restart the browser before trying again.

**The new kernel starts with a fresh home.** It opens a separate workspace called `waffle-os-home`. Files saved by the previous kernel stay in this browser profile. Waffle OS leaves them in the old workspace and does not import them. Use the earlier build on the same origin to access those files. Clearing site data removes both workspaces.

The first boot installs commands in the background. Try `ls` or `python3 -c 'print(42)'`. A command waits for its files. Ctrl+C cancels the wait. Later boots reuse installed files from OPFS.

Run `btop` to see CPU activity and running processes. Press `q` to return to the shell. New workspaces start with settings in `~/.config/btop/btop.conf`. Upgrades leave existing homes alone, including settings you edited or deleted.

Use `pkg list` to see what is installed and `pkg install NAME` to retry a download. After an upgrade, `status` shows where to find any saved system edits. Copy what you want into home before running `pkg clean`.

Waffle OS runs in one tab at a time. When another tab takes over, it restarts Waffle OS from the saved disk. The previous tab can stay open. Use `save` to checkpoint files and `exit` to close the workspace. The `reset` command removes everything in `/home/user` after confirmation. It keeps the installed programs.

## Desktop and Console modes

The page opens in Desktop mode. Add `?shell=console` or `?shell=desktop` to the URL to switch; the browser remembers the last choice.

**Desktop mode.** Terminal 1 opens in a window under a top bar. The Waffle OS menu opens new terminals and switches layouts (Float, Scroll, Tile); it also reboots and powers off. Windows have maximize, full screen (terminals only) and close buttons, and a double-click on a title bar maximizes. Closing the last window leaves an empty desktop with the machine still running. Boot messages show on the desktop until Terminal 1 opens, and again when the system stops. Errors show in the message bar.

**Console mode.** `/dev/console` fills the page with no chrome. A GUI program takes the whole page while it runs, one window at a time. Typing `exit` at the console powers off.

**On a phone.** A touch screen narrower than 720 px shows one app at a time. The status bar holds the menu and a pill with the front app's title and window count. Apps stay in the order you opened them, or the one you put them in. Swipe the handle at the bottom of the screen sideways to go to the app on either side, or up to see every app as a card. Tap a card to open it, flick it up to close it, or hold it and drag it to another place. Tap `+ Term` at the right end for a new terminal. While a terminal is in front, a key row adds Esc, Tab, Ctrl, Ctrl-C, Ctrl-D and the arrows.

**Moving windows.** Drag a window by its title bar, or hold Alt+Shift and drag it from anywhere inside. With a finger, hold the title bar until the window lifts, then drag. In Floating, the window stays where you let go. In the other two layouts it shrinks while you hold it, and the other windows keep their places until you let go. Escape puts it back.

- **Scrolling:** a bar shows the gap it will drop into. Move to either side of the screen to scroll the other columns past.
- **Tiling:** a highlight shows what you are aiming at. Drop near the side of another tile to split that tile, or on its middle to swap the two. Drop at an edge of the desktop to take that half of it.

### Keyboard shortcuts

Every chord is Alt+Shift plus one key, so Ctrl and Cmd shortcuts stay with the browser and plain Alt stays with the terminal. Button tooltips show the same chords, as `⌥ ⇧ ↵` on macOS.

On a Mac, Option+Shift also types characters, and which ones depends on the keyboard layout. A key that types an ASCII character this way, such as `]` on a French layout or `{` on an Italian one, types it and runs no shortcut.

| Keys                     | Action                               | Modes              |
| ------------------------ | ------------------------------------ | ------------------ |
| Alt+Shift+H, Alt+Shift+L | Previous or next window              | Desktop, Console   |
| Alt+Shift+Q              | Close the focused window             | Desktop, Console   |
| Alt+Shift+Enter          | New terminal                         | Desktop            |
| Alt+Shift+Space          | Next layout                          | Desktop            |
| Alt+Shift+M              | Maximize or restore                  | Desktop            |
| Alt+Shift+F              | Full screen                          | Desktop            |
| Alt+Shift+O              | Show or hide every app               | Desktop on a phone |
| Alt+Shift+arrows         | Move the focused window that way     | Desktop            |
| Alt+Shift+-, Alt+Shift+= | Make it narrower or wider            | Desktop            |
| Alt+Shift+[, Alt+Shift+] | Make it shorter or taller            | Desktop            |
| Escape                   | Close the menu, app cards or a popup | Desktop, Console   |
| Escape during a drag     | Put the window back                  | Desktop            |

In Console mode, Alt+Shift+H and Alt+Shift+L step through the console and each open GUI window, in the same order as the cards on a phone.

Alt+Shift+arrows move a column in Scrolling, swap two tiles in Tiling and nudge a window in Floating. On a phone they move the app along the cards, or the focused card while the cards are open. Columns have a width to change and no height. A phone app has neither.

## Tests on a real GPU

`bun run e2e` runs Chromium, Firefox and WebKit on software rendering. Specs tagged `@hardware-gpu` need a real WebGPU adapter and run only when you opt in:

```sh
bun run build
WAFFLE_E2E_GPU=hardware bun run e2e
```

This runs one `chromium-hw` project with headless Chromium on the machine's GPU: Vulkan through ANGLE on Linux, Metal on macOS. Linux needs a working Vulkan driver (`vulkaninfo --summary` lists the GPU). The smoke spec fails when the page or a Worker gets a fallback or software adapter, and attaches the adapter's vendor, architecture, features and limits to the report.

See the [ownership map](docs/architecture/owners.md) and [verification commands](AGENTS.md).
