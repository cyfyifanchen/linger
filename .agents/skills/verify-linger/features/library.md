# Library, file entry paths and search

Verify that users can organize and find the same authorized Document across product surfaces.
Use the [shared execution and evidence rules](README.md).
The current Library routes are `/t/{tenantId}/library` (`?tab=owned|shared|meetings`, `?meetings=today|7d|all`, and `?folder=<placementId>`, rendered without a sidebar, with `Recent`, `Sort documents`, drag-and-drop upload queue, and `Organize Shared with me`), `/t/{tenantId}/library/wiki/:collection?` (without sidebar, including `/library/wiki/graph`), `/t/{tenantId}/documents/{documentId}` (with `LibrarySidebar` and `Page history`), `/t/{tenantId}/library/meetings?entry=<id>` (`&file=summary|transcript`, with `LibrarySidebar`; without `entry`, redirects to `/t/{tenantId}/library?tab=meetings`), and `/t/{tenantId}/wiki-preview?page=` (with Wiki-mode `LibrarySidebar`). Retired paths `/t/{tenantId}/library/{my-documents,shared-with-me,documents}` redirect to `/t/{tenantId}/library`.

## Create, import and organize

**Reuse:** `room-document-assets.spec.ts` and `room-document-office-preview-entry.spec.ts` cover real Document uploads and previews; Library unit tests (`library-documents-page.test.tsx`, `library-overview.test.tsx`) cover Library actions.
The real Document baseline proves direct-link editing and reopening, not every Library action.

**Journey:** Open **Library** and create a Markdown page in `My pages`.
Import a known file, open it, rename it, and reopen it through the tree and its existing link.
On Library home, `Create in My pages` exposes `New file` (creates an editable native Markdown page directly), `New folder`, `Import` (uploads a versioned file, including Markdown, rather than creating an editable native page), and `Upload folder`. In the Document sidebar (`LibrarySidebar`), choose `Create in Owned by Me` → `New file` → `md`. Use `Actions for <folder>` on desktop Library home or in the sidebar to rename, move, or delete an empty folder. Opening a folder uses the separate `Open folder <name>` control.

On desktop Web and in the Desktop app, check both file tabs. Hover over a file and focus its link. The file icon should stay visible until you press Select. Check a file, Shift-select a range, and select all files in the current folder. Verify that the floating bar counts only direct Documents. Press Escape and check that file icons replace the checkboxes. Use Select again to move files together, then use disposable files to check the single deletion confirmation. A shared file without delete access remains movable and blocks deletion of the selection until deselected. On a phone, check that tapping the file icon opens the file and that Home has no selection controls or folder menus.

HTML import is supported as a file with an isolated preview, not as a BlockNote body.
When folder or deletion behavior changes, exercise the current supported action and its owning contract.
Do not infer a storage deletion from removing a placement or Room binding.

An apparently empty folder can retain a trashed Document's placement.
The current lifecycle deliberately rejects deleting that folder with
`DOCUMENT_FOLDER_NOT_EMPTY`; restoration keeps the Document's location.
Reuse `TestUnifiedDocumentLifecycleTrashesAndRestoresBindings` for this contract.
Verify the rejected deletion leaves the folder intact. Record the misleading
empty-state or missing recovery UI separately from backend contract violations.
For fixture cleanup only, use the supported Restore API, move the restored
Document to the root, delete the now-empty folder, then trash the owned Document.
Do not change the rejection assertion merely to make this recipe pass.

**Pass:** The created/imported content is readable and persists across a fresh session.
Rename updates the appropriate views while retaining the same Document identity.
Ownership, placement and access remain consistent with the current Document contract.
A failed import or rename reports the failure without presenting an unsaved object as complete.

For Duplicate, require a new Document ID and the same source content after a fresh
read. Delete that copy through the UI, confirm its read is rejected, and confirm
the original remains readable. Verify Restore through the supported API when no
UI entry is exposed, then read the restored copy in a fresh browser context.
Label the API restoration separately from UI actions. Delete only this recipe's
owned copies during cleanup; do not infer that Trash is immediate physical erasure.

**Evidence:** Keep the source filename/content, Document ID, visible tree, resulting metadata and fresh read.
Current UI hints include `Create in My pages` and `Actions for <title>` on the Library home, `Create in Owned by Me`, `Actions for <filename>`, and `Actions for <folder>` in the Document sidebar, `Actions for shared document <filename>` / `Actions for shared folder <name>` in the Shared with me tree, and `More Document actions` (in the top-right bar above the title for editable native Documents, which shows save status only for Read only, Connecting, Offline, or a save error, and also Saving in Read mode, and in the top header for versioned previews/HTML/mail canvases; omitted on Wiki pages).
Verify current labels before driving a refactored build.

## Cross-entry reading and previews

**Journey:** Attach an authorized Document to a Room and open it from the message, Room sidebar `Documents` launcher (`Files` tab) and **Library**.
For chat attachments, also confirm images open in the full-screen `MessageImageViewer` lightbox (`Download {name}` + `Close`) rather than a side-panel tab, videos render an inline `<video>` player in chat, and non-image cards expose direct `Download {name}` alongside `Open`/`Preview`.
When an Agent delivers a live previewable file, document card, or `artifact_tree` in an open Room (or any `canvas` card, which auto-opens author-agnostically), confirm it auto-opens in a side-panel `file` tab (preserving earlier tabs), while Human non-canvas uploads, download-only binaries, `html_fragment` cards, `meeting_notes` completions, and cached Room replays do not auto-open (`auto-open-message-file.test.ts`).
Use representative supported text, image and Office files when those preview paths change.
For download-only formats, download and inspect the expected bytes.

**Pass:** Entry paths resolve the intended Document and content under their actual permissions.
A visible filename header (document breadcrumbs are screen-reader-only; visible folder breadcrumbs appear on Library home `?folder=...`) is not proof of preview support.
ZIP and unknown binaries can remain download-only when that is the supported behavior.
Loading or failure states remain distinguishable from an empty file.

**Evidence:** Record each exercised entry, its Document identity, the visible body or downloaded file, and a fresh-session read.
Use [Documents](documents.md) for editing, collaboration and actual Agent-produced file delivery.

## Search and return to context

**Reuse:** `apps/web/src/features/search/global-search-dialog.test.tsx` covers the search UI and its supported targets.

**Journey:** Create an authorized Room message and Document with distinct unique markers.
Search through the product, open each result, and confirm the intended context and content.
For a Thread result, use the [Room recipe](rooms.md#room-collaboration).
After trashing the Document, repeat its search. For Room messages, test a principal without Room access separately; losing Room access does not withdraw an active Agent’s Space-wide Document access.

**Pass:** Supported searches find the intended saved objects and open usable destinations.
A result from another fixture object must not substitute for the new marker.
Search does not disclose bodies or navigation targets beyond current visibility rules.
Substring matching does not promise semantic or fuzzy search.

For a denial comparison, inspect result identities and types. Every Human in the same Space can read and search every active Document in that Space (`TestHumanReadsEveryActiveDocumentOfTheSpace`), so prove denied Document search by trashing the Document or searching from an Account in a **different Space**. For Room Messages, non-members and post-leave hits stay absent while an authorized Room with the same marker may still appear; do not require the entire Search dialog to be empty. Pair a positive owner read with a separate-session negative read of the exact object.

**Evidence:** Keep the query, result identities, opened body and the authorized/denied comparison when exercised.

## Meetings and personal visibility

**Journey:** Open an authorized archived meeting in the **Meetings** tab (`/t/{tenantId}/library?tab=meetings`, supporting the `Today`, `Past 7 days` (default), and `All meetings` ranges, each day's meetings beside one date tile, the `All meetings` month strip, and meeting search) with distinct participants and a unique transcript marker.
Inspect its recording and transcript (`Transcript` / `Summary` tabs and reader controls on `/t/{tenantId}/library/meetings?entry=<id>&file=summary|transcript`, with the audio player rendered at the bottom of `Summary`), attribution and source Document identity.
Delete it from its row's actions menu in Meetings (`HideMeetingDialog`), then reopen the list and the `All meetings` month strip.
For a fresh recording, `summary.md` appears only after the meeting's Wiki refresh publishes. The meeting page has no refresh action.

**Pass:** The meeting disappears from the Space's Meetings list and month strip (`capture_sessions.hidden_at` is currently scoped by `(id, tenant_id)`, so hiding is Space-wide in single-Human deployments rather than per-Human).
The `capture_sessions` record, underlying recording/transcript Documents, and already-published Memory/Wiki outputs remain intact and readable under their existing permissions.

**Evidence:** Keep Human identity, Capture/Document IDs, deletion confirmation, refreshed Meetings list, and fresh direct Document reads.
Reuse `apps/web/src/features/memory/meeting-page.test.tsx`, `apps/web/src/features/memory/meetings-panel.test.tsx`, and `apps/teamhub/tests/integration/hidden_meeting_test.go`.
The UI action is owned by `apps/web/src/features/memory/hide-meeting-dialog.tsx`.
Seeded archived media proves browsing and hiding, not real recording or transcription.

## Sources

- [Library rules](../../../../apps/web/src/features/library/AGENTS.md)
- [Documents editor rules](../../../../apps/web/src/features/rooms/documents/AGENTS.md)
- [Document assets E2E](../../../../apps/web/e2e/room-document-assets.spec.ts)
- [Office preview entry E2E](../../../../apps/web/e2e/room-document-office-preview-entry.spec.ts)
- [Current routes](../../../../apps/web/src/app/router.tsx)

## Organization and representative formats

Use a disposable folder tree and uniquely marked files to create, rename, move, copy (`Copy to My Documents`), and delete through available UI controls (folder rename/move/delete on Home or via `LibrarySidebar`; Document sharing was removed).
Check the same Document from `My pages` (`Owned by Me`), `Shared with me`, Room and Task bindings.
Distinguish a new copy from another binding to the same Document; compare IDs and fresh content.
Test a denied destination and a deleted source; failed operations must not leave an apparent success or an orphaned visible entry.

Inspect representative PDF, DOCX, XLSX, PPTX, legacy Office, CSV/TSV, audio, video, SVG, image, text, Markdown, HTML and Mermaid previews where supported.
Compare rendered content with known source facts, including a table/image and a non-ASCII filename.
An unsupported format needs an honest download/unavailable state, not a blank successful preview.
HTML/Mermaid content must not gain parent-page scripting or private API access.
Use existing preview fixtures for deterministic cases and retain one real user open/download per relevant format.
Record unavailable viewers, uncalculated spreadsheet formulas and unsupported rendering explicitly.

## Meeting archive separation

Run [Meetings and personal visibility](#meetings-and-personal-visibility) to confirm hiding removes the meeting from Meetings views while leaving the underlying archive Documents and published Wiki summary intact.
A seeded archive validates browsing and hiding only; actual recording, transcription and recovery use the [Voice recipe](voice.md).
