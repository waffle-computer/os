# Waffle OS ownership

| Boundary        | Responsibility                                                                                                                                                                                                                                                     |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/session/`  | Owns one runtime, its workspace lease, program collection, launch directory and base environment. Keeps the last valid terminal grid and at most one foreground command, PTY and reader. Handles launch, byte I/O, resize, package operations, reset and disposal. |
| `src/launcher/` | Runs the temporary prompt and parses literal arguments. Passes only directory and environment changes from `cd`, `export` and `unset` to `session.runForeground`.                                                                                                  |
| `src/terminal/` | Owns one Ghostty instance, font, theme, focus, prompt extension and subscriptions. Forwards input only to an attached foreground guest. Has no runtime handle.                                                                                                     |
| `src/ui/`       | Connects the prompt, output and reset controls to `initialProgram`. Owns the viewport, status display, package list, reset confirmation, reconnect and mobile controls. Reads session state directly.                                                              |
| Waffle          | Manages files, writer exclusion, launch permissions, processes, signals, termios and the program cache.                                                                                                                                                            |
| Ghostty         | Parses VT sequences, encodes keys, fits the grid and paints the terminal.                                                                                                                                                                                          |

The current entry point displays storage and session controls. The launcher, terminal and window controls come later. Moving or hiding a view must leave the session running.

Only a ready session accepts work. Close and reset stop admission before waiting for cleanup. Waffle holds the exclusive lease on the named OPFS root. Reset removes only `/home/user` and waits for a durable commit and a fresh session before reporting success.
