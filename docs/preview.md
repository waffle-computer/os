# Update a staged preview

A page can request a Worker or a module long after it opens. Each preview keeps the immutable assets of the last distinct build alongside its own. Staging the same build again keeps both sets, even when the demos or server change. The next distinct build drops files that only the oldest page used. Switching servers can still interrupt a transfer already in progress.

Run `bun run build` first. For a new preview, run `bun run preview:stage "$next"` with an empty destination outside the build tree. Add `--demos "$inputs"` to include demo programs. Run `bun server.ts` from the staged directory.

## When an open page loses a file

If startup fails, the page checks the failed file only when it can identify a required script, stylesheet or one of the console's Wasm files. A 404 from a different build offers **Reload**. Reload keeps the page URL and shell choice. It never erases the workspace. A missing speculative preload or an offline request keeps the usual diagnostic. The page asks for its [first files](architecture/owners.md#first-files) ahead of the code that needs them. A failure that early proves nothing: the code asks for the file again, and only that answer counts.

A browser does not say which file a Worker missed. If a start fails and names no file, the page checks the files of all Workers that a console needs, which the build lists in the page. The page does the same when it loses its storage, or when init exits, before a shell has started. The failure always keeps its message and its own **Retry** or **Reboot**. If one of the files is gone, the page also says that Waffle was updated and offers **Reload** beside that button.

After an update the console's files, the session's files or both can be missing. A missing file of either one offers **Reload**. If the console fails while the session is still loading, the page says that it is checking for an update and waits up to five seconds for the session's answer. Otherwise it shows why the console failed. In the rare case where that check starts just before the five seconds are over, the reason can appear almost eight seconds after the failure. A Wasm file that arrived but does not compile keeps the browser's own message and is not checked.

The page holds a failure back for up to three seconds while it checks the file. It shows the failure after that and lets the check run for up to 30 seconds. **Reload** replaces the failure if the check then proves an update. A failure that starts a check for Workers shows at once, and **Reload** joins it later. A retry or the boot menu cancels the check. The boot menu and its reset view keep their own message, because they offer other choices beside it.

The check for Workers does not say that a missing Worker caused the failure. It proves that another build is live and that the server no longer has a file every start needs. **Retry** and **Reboot** can still work while the browser has that file in its cache, even without a connection. **Reload** gets the current version. If the page cannot load again, both buttons come back.

This check belongs to the failure on the screen. It ends, with its requests, when that failure goes away: after **Retry** or **Reboot**, when the session closes, and when the page follows another tab. The page does not check for Workers once a shell has started, for a damaged or cleared workspace, in the boot after a reset, or for a script that did not load, which has its own check.

If the page's own first script does not arrive, nothing else can start. The page checks that script in the same way and offers **Retry**, which loads the page again, unless the check proves an update. Pressing **Retry** ends the check.

The first program that forks makes the runtime download `wafflify.wasm`. Init forks to start the first shell, so this happens during startup. The runtime asks again once after a dropped connection or a 5xx answer. If the file still does not load, it tells the page why. The page then asks the user to check the connection and try again, or to reload if the site refused the file or sent something else. Console mode halts with **Retry**. Desktop shows the message in the bar until a shell starts.

The stock shell loads its Wayland listener before the workspace is ready. It reuses that listener while programs run. The browser tests add two cold imports to a separate test build to exercise the live **Save and reload** action. This covers the save contract without treating an opaque Worker error as evidence of an update.

**Later** leaves programs running. Before accepting, save any edits still in open programs. Session checks that the disk can be saved, asks init to power off, saves the last writes and leaves the workspace. A failed first save leaves the shell open. If shutdown or the final save fails, the page stays open and shows the reason.

## Update an existing preview

1. Record the active server's nonzero generation, revision, command and port. Download its workspace into private scratch and check the generation and revision again. Restart if either changed. Extract with a safe archive reader that rejects links, special files, duplicate names and paths outside the destination. Never run the downloaded server.
2. Use that extracted directory as `$previous`. For the first update of an older preview without an inventory, follow the instructions below. For subsequent updates with demos, run

   ```sh
   bun run preview:stage "$next" --previous "$previous" --demos "$previous/dist/demos"
   ```

   Omit `--demos` for a preview without demos. Staging checks that the old demo manifest matches the names, lengths and SHA-256 hashes regenerated from the Wasm files. To replace the whole set, use `--demos "$inputs" --replace-demos`. Each demo can be up to 64 MiB and its manifest up to 1 MiB.

3. Check the whole stage, including the server, metadata and compressed files. Staging allows up to 10,000 files and 256 MiB expanded. Check the packed upload against the same byte limit. Discard incomplete stages.
4. Keep the same command and port. For a Mesh update use `--max-size 256MiB` and `--expected-generation` with the generation recorded before download. On conflict, download the new workspace and stage again in an empty directory. Check readiness, the served build ID, a retained asset and the demo hashes before removing scratch.

## First update of an older preview

Verify the previous workspace against its clean release. Use GNU tools to make the checksum list below from a trusted copy of the original stage. A clean application build alone lacks the demo manifest. If the original stage is unavailable, stage the verified build again with the original verified demo inputs and the original staging script. Use that stage as `$clean`. Check the demo command names, byte lengths and hashes against the published set. Stop if you cannot establish which demos were present. Keep the checksum list outside both stages.

```sh
(
  cd "$clean/dist" || exit 1
  find assets -type f ! -iname '*.br' ! -iname '*.gz' -print0 | LC_ALL=C sort -z | xargs -0 sha256sum
  if test -f demos/manifest.json; then sha256sum demos/manifest.json; fi
) > "$work/first.sha256"
```

Add `--bootstrap-inventory "$work/first.sha256"` to the update command once. A stamped preview requires its own intact `preview.json`. Stop if metadata is missing or damaged.

## Inspect a stage

`preview.json` sits beside the bundled server, outside the served `dist` directory. It records the build ID and two lists of paths, sizes and SHA-256 hashes. The current list and the original HTML determine the ID. A separate digest records the demo manifest, or null if there were no demos. This lets staging detect a missing demo directory without rotating the two builds when only the demos change. The other list contains only retained files. A shared URL must have identical bytes across builds. Staging regenerates all gzip and Brotli sidecars.

The `waffle-build` meta element carries the ID. Both `/` and `/index.html` revalidate with an ETag for the build and encoding. A missing asset at a canonical URL returns 404 with `Cache-Control: no-store` and `X-Waffle-Build`. An unstaged site has no build marker.
