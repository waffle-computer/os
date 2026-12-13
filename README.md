# Waffle OS

Waffle OS opens a persistent browser workspace on the [Waffle kernel](https://github.com/waffle-computer/kernel).

```sh
bun install --frozen-lockfile
bun run dev
```

Open the local URL in its own tab. Remote hosts need HTTPS and cross-origin isolation. Files live in this browser's origin-private storage. Clearing site data removes them.

Boot loads 40 programs, including Python. Press Ctrl-C to skip the remaining downloads or open `/?preload=0` to load commands on first use. Type `help` for commands or `status` for storage, program and terminal details.

Only one tab can write at a time. Press `t` to ask the idle tab to save and release the workspace or `r` to retry. Use `save` to checkpoint files and `exit` to close the workspace. The `reset` command removes everything in `/home/user` after confirmation.

See the [ownership map](docs/architecture/owners.md) and [verification commands](AGENTS.md).
