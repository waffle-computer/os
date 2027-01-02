# Update a staged preview

A page can request a Worker or a module long after it opens. Each preview keeps the immutable assets of the last distinct build alongside its own. Staging the same build again keeps both sets, even if the server changes. The next distinct build drops files that only the oldest page used. Switching servers can still interrupt a transfer already in progress.

Run `bun run build` first. For a new preview, run `bun run preview:stage "$next"` with an empty destination outside the build tree. Run `bun server.ts` from the staged directory. Staging rejects builds mixed with standalone desktop output, tests or example programs. Rebuild the site to get a clean `dist` directory.

For a private build, write the site to a fresh directory outside the checkout. Pass that directory as `sourceDir` to [`stagePreview`](../scripts/stage-preview.ts). Keep both directories private. Never use a private stage as `--previous` for a public preview. The server would still serve the retained files.

## When an open page loses a file

If startup fails, the page checks the URL of a required script, stylesheet or terminal Wasm file. A 404 from a different build offers **Reload**. Reload keeps the page URL, shell choice and workspace. An offline request or a Worker error without an attributable URL keeps the usual diagnostic. If a speculative request for a [first file](architecture/owners.md#first-files) fails, the code that needs it tries again. Only that second failure can trigger a check.

The [boot choice](architecture/boot.md#handoff) determines which files matter. Both targets need the Ghostty emulator and bridge Wasm files. Console uses only the Canvas 2D renderer. Desktop also tracks its other renderers and the Solid presentation. A missing Desktop-only file cannot trigger a reload offer in Console. A Wasm file that arrives but fails to compile keeps the browser's own message.

The [page host](../src/ui/page-host.ts) opens the selected terminal and loads the session in parallel. Either operation can reveal an update. If the terminal fails first, the page checks for an update and gives the session import up to five seconds to finish. A file check that starts just before that deadline can take another three seconds before the page shows the terminal error.

The page holds a failure back for up to three seconds while it checks the file. It shows the failure after that and lets the check run for up to 30 seconds. **Reload** replaces the failure if the check then proves an update. A retry or the boot menu cancels the check. The boot menu and its reset view keep their own message, because they offer other choices beside it.

If the page's own first script does not arrive, nothing else can start. The page checks that script in the same way and offers **Retry**, which loads the page again, unless the check proves an update. Pressing **Retry** ends the check.

A kernel script failure can arrive as a `RuntimeFileError` with the URL that failed. The page checks that URL against the active build before offering **Reload**. Packed programs can carry their own fork code. Bash downloads additional fork code from the program release when it needs it. Those requests carry the file digest and do not identify a change to the site.

Only a local Desktop boot opens a Wayland listener. The session opens it before starting init, and the compositor reuses it for that boot. The [browser tests](../tests/e2e/update-build.ts) add two imports to the Desktop stage in a separate build to exercise **Save and reload** while programs run.

**Later** leaves programs running. Before accepting, save any edits still in open programs. Session checks that the disk can be saved, asks init to power off, saves the last writes and leaves the workspace. A failed first save leaves the shell open. If shutdown or the final save fails, the page stays open and shows the reason.

## Update an existing preview

Start a fresh stage when replacing a standalone desktop or a preview that supplied example commands. The new inventory accepts only a build ID and the two asset lists.

1. Record the active server's nonzero generation, revision, command and port. Download its workspace into private scratch and check the generation and revision again. Restart if either changed. Extract with a safe archive reader that rejects links, special files, duplicate names and paths outside the destination. Never run the downloaded server.
2. Use that extracted directory as `$previous`. For an unstamped preview, follow the instructions below. For a stamped preview, run

   ```sh
   bun run preview:stage "$next" --previous "$previous"
   ```

3. Measure the complete stage, including the server, metadata, retained assets and compressed files. Staging allows up to 10,000 files. The index and inventory must each fit in 1 MiB. Discard incomplete stages.
4. For Mesh, set `--max-size` to a finite value that covers both the expanded stage and the packed upload. Mesh checks both sizes on create and update. Keep the same command and port. Pass the generation recorded before download to `--expected-generation`. On conflict, download the new workspace and stage again in an empty directory. Check readiness, the served build ID and a retained asset before removing scratch.

## First update of an unstamped preview

Verify the previous workspace against its clean release. Set `$clean` to a trusted copy of the original stage. Use GNU tools to make a checksum list outside both stages.

```sh
(
  cd "$clean/dist" || exit 1
  find assets -type f ! -iname '*.br' ! -iname '*.gz' -print0 | LC_ALL=C sort -z | xargs -0 sha256sum
) > "$work/first.sha256"
```

Add `--bootstrap-inventory "$work/first.sha256"` to the update command once. A stamped preview requires its own intact `preview.json`. Stop if metadata is missing or damaged.

## Inspect a stage

`preview.json` sits beside the bundled server, outside the served `dist` directory. It records the build ID and two lists of paths, sizes and SHA-256 hashes. The current list and the original HTML determine the ID. The other list contains only retained files. A shared URL must have identical bytes across builds. Staging regenerates all gzip and Brotli sidecars.

The `waffle-build` meta element carries the ID. Both `/` and `/index.html` revalidate with an ETag for the build and encoding. A missing asset at a canonical URL returns 404 with `Cache-Control: no-store` and `X-Waffle-Build`. An unstaged site has no build marker.

## Desktop without booting

The [desktop shell](architecture/desktop.md) has a separate test entry that runs without booting the OS. Run `bun run desktop:build` and then `bun run desktop:e2e` to test it in Chromium and WebKit, including touch. Vite writes the fixtures to `desktop-preview/dist`, outside the root `dist` directory that `preview:stage` copies.

CI also runs `bun run desktop:smoke` against the development server in Chromium to catch Solid warnings and errors.

Use `bun run desktop:dev` during development or `bun run desktop:serve` to inspect the built test page locally.

The preview opens one terminal. Use Command+P on Mac or Alt+Shift+K on Linux and Windows to find apps, settings, themes, files and window actions. Shift-click Terminal to open another window. Drag a title bar to an edge or corner to snap it. In the workspace overview, drag a window name between desktops or drag a desktop heading to reorder it. On phones, the button at the right of the taskbar opens the app cards.

Files reads and writes a Waffle filesystem in memory. Reloading resets its contents. The terminal accepts a few examples listed by `help`, and the editor shows a sample file. Neither starts a process. Settings saves preferences in this browser. Lock hides the desktop and blocks input until you unlock it. It does not protect files.
