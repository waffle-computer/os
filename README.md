# Waffle OS

Waffle OS opens a persistent browser workspace on the [Waffle kernel](https://github.com/waffle-computer/kernel).

This source requires a runtime with host interface 11 and a matching schema 7 program catalog. Check the runtime and program pins before building. Earlier releases cannot run this image.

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

Waffle OS runs in one tab at a time. When another tab takes over, it restarts Waffle OS from the saved disk. The previous tab can stay open. Use `save` to checkpoint files and `poweroff` to shut down. The `reset` command removes everything in `/home/user` after confirmation. It keeps the installed programs.

## Desktop and Console modes

Waffle OS starts Desktop automatically unless you choose another mode or have a saved preference. Press F2 or tap **Boot menu** early in startup to choose a mode. Open `?boot=menu` to wait for a choice. The browser remembers your selection when storage is available. Use `?shell=console` or `?shell=desktop` to override the saved choice. Both modes use the same files.

On Desktop, open apps from the command bar and browse your home in Files. Both modes run Bash and Python. Type `pkg list` to see the available programs or `status` to see storage and system commands.

The prompt shows your current folder. `~` is your home in this browser. A `✗` replaces `❯` if the last command failed. You can type immediately. In a Git repository, the branch and working tree marks appear when they fit on the line.

On a touch screen, hold a word in the terminal to select it. Drag to extend the selection, then lift and tap **Copy**. To paste into the current command, hold an empty area of the terminal and tap **Paste**.

**Console mode.** One Bash login shell fills the page on `/dev/console`. Ghostty draws text with Canvas 2D. Console starts no window manager, Wayland display or GPU renderer. Commands such as `status`, `pkg list` and `save` work in both modes. Use Desktop for graphical programs and extra terminal windows. Typing `exit` in the Console login shell powers off Waffle OS.

When another tab runs the workspace, Console can show its shared terminals one at a time. With multiple terminals, use Alt+Shift+H and Alt+Shift+L to switch, or tap **Next terminal** on the touch row. Typing goes to the selected shell once its output catches up. Graphical windows stay on the Desktop that opened them.

### Using Desktop

Terminal 1 opens between the top bar and the taskbar. Click the Waffle logo to open a terminal, change themes, lock the screen, reboot or power off. Choose Floating, Scrolling or Tiling in **Settings → Desktop** or the command bar. Double-click a title bar to maximize or restore a window. Typing `exit` closes that shell. Closing the last window leaves the machine running. Boot messages show on the desktop until Terminal 1 opens, and again when the system stops. Errors show in the message bar.

**On a phone.** A touch screen narrower than 720 px shows one app at a time. Tap the workspace button beside the Waffle logo to switch desktops. Swipe the handle sideways to switch apps, or swipe up to see every app as a card. You can also open the cards from the right end of the taskbar. Tap a card to open it, flick it up to close it, or hold it and drag it to another place. While a terminal is in front, a key row adds Esc, Tab, Ctrl, Ctrl-C, Ctrl-D and the arrows.

**Moving windows.** Drag a window by its title bar, or hold Alt+Shift and drag it from anywhere inside. With a finger, hold the title bar until the window lifts, then drag. In Floating, the window stays where you let go. In the other two layouts it shrinks while you hold it, and the other windows keep their places until you let go. Escape puts it back.

- **Scrolling:** a bar shows the gap it will drop into. Move to either side of the screen to scroll the other columns past.
- **Tiling:** a highlight shows what you are aiming at. Drop near the side of another tile to split that tile, or on its middle to swap the two. Drop at an edge of the desktop to take that half of it.

### Desktop keyboard shortcuts

Open the command bar with Command+P on Mac or Alt+Shift+K elsewhere. Search for an app, a theme, a layout or a window action. **Settings → Shortcuts** lists the keys for your platform.

On a Mac, Option+Shift also types characters, and which ones depends on the keyboard layout. A key that types an ASCII character this way, such as `]` on a French layout or `{` on an Italian one, types it and runs no shortcut.

| Keys                     | Action                               |
| ------------------------ | ------------------------------------ |
| Alt+Shift+H, Alt+Shift+L | Previous or next window              |
| Alt+Shift+Q              | Close the focused window             |
| Alt+Shift+Enter          | New terminal                         |
| Alt+Shift+Space          | Next layout                          |
| Alt+Shift+M              | Maximize or restore                  |
| Alt+Shift+F              | Full screen                          |
| Alt+Shift+O              | Show or hide every app on a phone    |
| Alt+Shift+arrows         | Move the focused window that way     |
| Alt+Shift+-, Alt+Shift+= | Make it narrower or wider            |
| Alt+Shift+[, Alt+Shift+] | Make it shorter or taller            |
| Escape                   | Close the menu, app cards or a popup |
| Escape during a drag     | Put the window back                  |

Alt+Shift+arrows move a column in Scrolling, swap two tiles in Tiling and nudge a window in Floating. On a phone they move the app along the cards, or the focused card while the cards are open. Columns have a width to change and no height. A phone app has neither.

## Tests on a real GPU

`bun run e2e` runs Chromium, Firefox and WebKit on software rendering. Specs tagged `@hardware-gpu` need a real WebGPU adapter and run only when you opt in:

```sh
bun run build
WAFFLE_E2E_GPU=hardware bun run e2e
```

This runs one `chromium-hw` project with headless Chromium on the machine's GPU: Vulkan through ANGLE on Linux, Metal on macOS. Linux needs a working Vulkan driver (`vulkaninfo --summary` lists the GPU). The smoke spec fails when the page or a Worker gets a fallback or software adapter, and attaches the adapter's vendor, architecture, features and limits to the report.

See the [ownership map](docs/architecture/owners.md) and [verification commands](AGENTS.md).
