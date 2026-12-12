# Library release review (c067b2b..7707254)

**Scope:** I reviewed the Library diff you attached. I checked the code around it in the working tree: `capture-service`, `screenshots`, `clip-repository`, `migrations`, `settings-store`, `PaletteApp` and the hooks. I did not run any tests or the app. The uncommitted multi-select changes were left out.

Several things hold up. Pinned clips are never pruned. `ON DELETE CASCADE` works because `foreign_keys` is ON. The FTS triggers pick up the raw `UPDATE` that restore does. Ctrl+5 maps to the new tab. Crop coordinates replay correctly after undo. Pause and resume invalidate the capture gate.

## P1

### P1-1: Rebuildable caches count toward the MiB budget, so running a search can permanently delete clips

- **File:** `src/main/storage/library.ts:42` (`size`), used by `prune()` at `:87`. `maintain()` runs on every recorded clip (`clipboard-archive-app.ts:193`).
- **Scenario:**
  1. Set _Maximum MiB_ to 200 while about 150 MiB is used, and confirm the dialog.
  2. Run one **Semantic** search over 30k clips. That stores about 3 KB of embedding per clip, roughly 90 MiB.
  3. Copy anything. `maintain()` runs.
- **Effect:** About 40 MiB of the oldest unpinned clips are deleted for good, with no prompt. The trigger was a read-only search. Rebuilding OCR on restore or import (`i.ocr_json`) does the same.
- **Fix:** Measure only user data in `size`: content, image bytes and labels. Drop `l.embedding` and `i.ocr_json`, or make them evictable before any clip is. Update the "MiB of clip data" label and the README to match.
- **Test:** Unit test in `library.test.ts`. Set the budget just above content + labels, insert a 1 MB `library.embedding` row and a large `ocr_json`, and expect `prune()` to return `[]`.

## P2

### P2-1: Every copy scans the whole table (plus every refresh while Library is open)

- **Files:** `library.ts:87` (`prune` via `maintain()` in `onRecorded`) and `library.ts:176` (`bytes` computed in every `list()`, which re-runs on each `history:changed`).
- **Effect:** `length(cast(c.content as blob))` reads every content page. With limits on, or with the Library tab open, each copy reads the whole archive on the main thread. On an archive of hundreds of MB this means visible UI stalls and capture lag.
- **Fix:**
  - Use `octet_length(c.content)`, which reads the record header and not the content, or keep a byte-count column.
  - Debounce retention: run it after a limit change, at startup, hourly, and at most once a minute after captures.
  - Compute `bytes` only when the Privacy & archive panel asks for it.
- **Test:** Spy on `prepare` or the SQL so `list({mode:'search'})` does not run the sum. Add a perf guard: `prune()` on 20k × 100 KB clips stays under a fixed number of milliseconds.

### P2-2: Semantic indexing is one unbounded IPC call that never stops, and it duplicates work

- **Files:** `library-rank.ts:37`, `clipboard-archive-app.ts:364`.
- **Scenario:** The first search over 10k+ clips makes about 600 sequential Ollama calls, each with a 60 s timeout. Changing the query, clicking again or paging starts another full pass. The renderer drops stale results, but the main process keeps embedding, and parallel passes embed the same unindexed rows twice. **Next page** re-ranks everything from scratch.
- **Fix:**
  - Share one in-flight indexer promise across requests.
  - Abort superseded requests with an `AbortController`.
  - Cache the ranked id list per query, so paging only slices it.
  - Optionally report indexing progress.
- **Test:** Mock `fetch` and fire two concurrent `semantic()` calls. Each document should be embedded once, and page 2 should not call `embed` for documents again.

### P2-3: Similar images decodes thumbnails on the main process, one by one

- **File:** `library-rank.ts:78`.
- **Effect:** The first **Similar images** run in a library with thousands of screenshots runs `nativeImage.createFromBuffer().resize()` for every image on the main thread. The whole app freezes, capture included.
- **Fix:** Compute the fingerprint at capture time in the existing OCR/analysis worker path. Failing that, yield every N images and cap the work per call.
- **Test:** With 500 fixture images and no fingerprints, `similar()` must keep the event loop free (for example, a `setImmediate` probe fires while it runs).

### P2-4: A failed backup leaves a partial unencrypted folder behind, and one bad clip aborts the whole backup

- **Files:** `library-files.ts:39`, `:48`, `:67`.
- **Scenario:**
  - A copy during export can prune a clip that has not been written yet. `maxClips` and the limits prune by `last_copied_at`, so this is likely after a restore: restored clips have high ids but old timestamps.
  - Any image file missing from the store also stops the export.
- **Effect:** The export throws. The handler returns "Transfer interrupted". A `Clipboard-<ts>` folder is left on disk with partial plaintext clips and no `archive.json`. Restore cannot use it, so the private data has leaked to disk for nothing.
- **Fix:**
  - Write into `Clipboard-<ts>.partial`, rename it on success, and delete it recursively on failure.
  - Skip vanished clips and missing images, and count them in the report.
- **Test:** Stub `shots.image` to delete a later clip, or to return `null` for one id. Expect the export to finish with "skipped 1". With a forced throw, expect no folder left in `root`.

### P2-5: A stale `until` in the Preferences form turns an ended pause back on

- **Files:** `Library.tsx:37`, `:110` and `clipboard-archive-app.ts:407`.
- **Scenario:**
  1. Click **Pause 15 min**. The local form `rules.until` becomes T.
  2. Resume from the tray or the Settings tab. `applySettings` clears `until` on the server.
  3. Back in Privacy & archive, edit domains and click **Save rules and limits**. The request sends `until=T`.
- **Effect:** Capture is silently paused again until T, and copies are lost. In the other direction, the Pause buttons send `result.rules` and then `setRules(next)`, which wipes any unsaved domain or limit edits.
- **Fix:**
  - Have the server ignore `until` in `library:rules`.
  - Add a separate `library:pause(minutes)` channel.
  - Re-read the rules in Library on `settings:changed`.
- **Test:** e2e. Pause, resume via `settings.update({captureEnabled:true})`, save limits, copy, and expect the clip to be recorded.

## P3

1. **Blur is not a real redaction** (`ImageTools.tsx:51`). The fixed `blur(10px)` leaves large or HiDPI text readable, yet the README lists blur next to solid redaction.
   - Fix: scale the radius to the region and pixelate, or label it "visual only; use Redact for secrets".
2. **Formula escaping breaks numbers** (`ocr-export.ts:80`). `-12.5` and `+48 600…` become `'-12.5` in CSV and Excel output, so OCR'd financial tables lose their numbers.
   - Fix: skip values that are plain numbers (`/^[+-]?\d[\d\s.,]*%?$/`).
   - Test: add these cases to `ocr-export.test.ts`.
3. **Startup crash on bad stored rules** (`library.ts:57`). If the stored `rules` or `collections` JSON is corrupt or from an older shape, `rules.parse` throws and the app does not start.
   - Fix: `safeParse` and fall back to `defaults`, with `until: 0`, and log the problem.
4. **Retention errors break captures** (`clipboard-archive-app.ts:193`). An exception from `maintain()` inside `onRecorded` reaches the capture path and turns a stored clip into an error outcome.
   - Fix: wrap it in try/catch with errlog, the same way the hourly interval does.
5. **Restore does not merge existing text clips** (`library-files.ts`, the `findByContent` skip). Their backed-up pin, labels and events are dropped, even though the UI says "Restore merges".
   - Fix: merge them, or change the copy to "skips existing clips".
6. **Wrong skip reason** (`capture-service.ts:337`). Domain, secret and timed-pause skips are reported as `excluded-app`, which misleads stats and acks.
   - Fix: add an `excluded-rule` reason.
7. **Stale Library UI**:
   - "Paused until" stays visible after the tray ends the pause.
   - The Detail pane keeps showing a clip that retention or Clear deleted.
   - Fix: subscribe to `settings:changed`, and re-check the clip on `history:changed`.
8. **Test gaps:** there are no unit tests for the MiB budget, for `semantic` with a mocked `fetch`, for `similar` or for `related`.

VERDICT: Not OK. P1-1 means a semantic search or an OCR rebuild silently and permanently deletes user clips when a MiB limit is set. P2-1 adds a whole-archive scan on every copy.

## Maintainer response for 0.2.0

- P1 resolved. The retention budget counts clip text, PNGs and labels only. The regression test exercises both caches above the limit.
- P2-1 resolved with metadata-only byte counts, an age-only query, explicit archive usage requests and delayed cleanup after capture. Startup and periodic retention failures are logged separately.
- P2-2 and P2-3 addressed with shared in-flight requests, cancellation, cached paging and event-loop yields. Initial thumbnail processing still uses the main process in small batches.
- P2-4 addressed with a temporary export directory, cleanup on failure, a final rename and an explicit skipped count for missing items.
- P2-5 addressed by separating the pause action from the form and reloading the active timer after settings changes.
- P3 changes include a cosmetic blur warning, numeric OCR output, fallback for invalid preferences, a distinct privacy skip reason and invalidation of deleted details. Restore keeps existing records intact and now describes this behavior explicitly.

The owner authorized one review. The original verdict above applies to the pre-fix snapshot. Validation after fixes uses automated tests.
