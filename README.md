# Waffle OS

Waffle OS opens a persistent browser workspace on the [Waffle kernel](https://github.com/waffle-computer/kernel).

```sh
bun install --frozen-lockfile
bun run dev
```

Open the local URL in its own tab. Remote hosts need HTTPS and cross-origin isolation. Files live in this browser's origin-private storage. Clearing site data removes them.

Only one tab can write at a time. **Take over** asks the idle tab to save and release the workspace. **Reset home** removes everything in `/home/user` after confirmation.

See the [ownership map](docs/architecture/owners.md) and [verification commands](AGENTS.md).
