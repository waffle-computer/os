# Desktop preference writes

## Prior art

[Cache.put](https://developer.mozilla.org/en-US/docs/Web/API/Cache/put) replaces an entry by request key. The old single key lets a canceled upload change the bytes behind an existing choice. [idb-keyval's update](https://github.com/jakearchibald/idb-keyval/blob/17a69a1165bef486d88950cb47d3913744f038ac/src/index.ts#L119-L145) reads and writes under one transaction. Keep that principle with [Web Locks](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API) around the existing Web Storage record. [TabJS](https://github.com/buildwithdarsh/TabJS/blob/4527b3149263df33c9c32cbe0ce5943e7e89d845/src/manager.ts#L610-L635) replicates live state. Here each tab keeps its own live view and reads shared choices on attachment.

## Ownership and publication

Settings owns the current choice, cancellation and object URLs. The image store writes each candidate to a fresh UUID in its own cache. Only after that write completes may the current choice publish the ID with its theme and wallpaper in one preference write. Keep the ID for the gallery when a built-in is selected. Retire the displaced ID on successful replacement or the candidate on cancellation or failed publication. Never publish a retired ID again. Remove the shared image slot and the queue that serialized large writes.

Serialize only the short read, merge and write across browser tabs. Each edit changes just its own controls, layout or appearance. A delayed automatic fallback may replace only the selection it read. Restoration and local notifications alone never write preferences. Repair a saved selection only when its custom image is missing or corrupt. A failed cache read, a timeout or a theme wallpaper that fails to load keeps the temporary background until the next deliberate choice or reload.

Each deliberate choice gets a fresh ID even when someone returns to the same wallpaper. An upload can publish only if the saved choice still matches the one at the click. Picking an image already loading at startup shares its decode and follows the same publication check. A font or layout edit keeps the choice ID.

## Earlier custom wallpapers

The previous cache used one path, `/waffle/desktop/wallpaper`. A canceled upload could overwrite that path, so the remaining bytes cannot reliably identify the selected image. Desktop leaves the old entry untouched. A saved custom selection without an image ID falls back to the theme default and saves that wallpaper when it loads. To restore a personal photo, open **Settings → Appearance → Add wallpaper** and select the original file.

## Threat model & non-goals

Treat saved values and image bytes as untrusted. Confine cache keys to validated IDs. Account for denied storage, late completions, replacement attachments and overlapping edits. A failed custom publication leaves the previous selection intact. Cleanup touches only known obsolete IDs. Crashes, eviction and failed deletes can leave missing or orphaned data. Sweeping unknown entries risks deleting another tab's pending write. Live replication, crash recovery and coordination with unrelated writers are outside this change.

## Delivery and checks

Ship the state and image changes with the regression tests in one change. Hold a replacement write across cancellation, disposal and a second upload. Reopen from storage and check the bytes. Interleave two tabs' edits and delayed restores. Check denied storage and cleanup failure. Keep the existing first-frame and timeout tests. Verify one cache write per candidate, no cache scan, and no extra network requests on startup.
