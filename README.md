# Waffle OS

Waffle OS opens a persistent browser workspace on the [Waffle kernel](https://github.com/waffle-computer/kernel).

```sh
bun install --frozen-lockfile
bun run dev
```

Open the local URL in its own tab. Remote hosts need HTTPS and cross-origin isolation. Files live in this browser's origin-private storage. Clearing site data removes them.

The first boot installs commands in the background. Try `ls` or `python3 -c 'print(42)'`. A command waits for its files. Ctrl+C cancels the wait. Later boots reuse installed files from OPFS.

Use `pkg list` to see what is installed and `pkg install NAME` to retry a download. After an upgrade, `status` shows where to find any saved system edits. Copy what you want into home before running `pkg clean`.

Waffle OS runs in one tab at a time. Other tabs show that it is running elsewhere and start from the saved disk once that tab closes. Use `save` to checkpoint files and `exit` to close the workspace. The `reset` command removes everything in `/home/user` after confirmation. It keeps the installed programs.

## Tests on a real GPU

`bun run e2e` runs Chromium, Firefox and WebKit on software rendering. Specs tagged `@hardware-gpu` need a real WebGPU adapter and run only when you opt in:

```sh
bun run build
WAFFLE_E2E_GPU=hardware bun run e2e
```

This runs one `chromium-hw` project with headless Chromium on the machine's GPU: Vulkan through ANGLE on Linux, Metal on macOS. Linux needs a working Vulkan driver (`vulkaninfo --summary` lists the GPU). The smoke spec fails when the page or a Worker gets a fallback or software adapter, and attaches the adapter's vendor, architecture, features and limits to the report.

See the [ownership map](docs/architecture/owners.md) and [verification commands](AGENTS.md).
