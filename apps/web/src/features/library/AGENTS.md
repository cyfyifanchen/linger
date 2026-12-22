# Tenant Library Surface

- Own the Tenant-scoped Library layout and its Home file tree.
- The Library home (`/library`) is for finding Documents: no sidebar, a Recent
  card row, and My pages / Shared with me / Meetings tabs (`?tab=`). The
  Meetings list is a tab, not a route; `/library/meetings?entry=<meeting id>`
  opens one read-only meeting, and without `entry` it redirects to the tab.
  The built-in guides (`guides/`, bundled in Web, never Documents or Wiki
  sources) are example pages: rows in the My pages root, below one's own
  pages (alone, above a bar that points to New and drops, while nothing is
  owned). Recent shows up to twelve explicitly opened files from My pages or
  Shared with me across folders, newest open first. Hide it when empty.
  Guides, generated Wiki pages, imported mail and meeting files stay out.
  A personal page used as a Wiki source remains eligible. Each guide reads at
  `/library/guides/:guideId`.
  An empty Shared with me root, and Meetings before the first meeting, show
  the same kind of bar saying where their items come from. The bars carry no
  buttons: New in the header is the one way to create.
  My pages keeps its usual loading skeletons, since its empty state has the
  same layout. Shared with me and Meetings draw nothing until their data
  loads, so they do not flash a listing that then turns into an intro.
- My pages and Shared with me list their tree one Folder level at a time
  (`?folder=` opens a level); a Document inside a Folder never shows at the
  root. The smart view only supplies each row's Visible in sources.
  `?folder=<placement id>` opens one Folder: a breadcrumb, then only its direct
  child Folders and Documents from that tab's tree. On My pages the New menu
  and file drops target the open Folder.
- On desktop Web and in the Desktop shell, Home offers file selection and
  folder menus. Touch-only browsers keep the original file links, single-file
  actions and folder navigation. File icons remain links on hover and focus.
  Only Select enters selection mode, replacing the icons of direct Documents
  in the current folder with checkboxes. Shift uses the displayed sort order.
  Changing Tenant, tab or folder clears the selection. Guides, Recent,
  pending uploads, Meetings and folders are never batch targets.
  Send one move or trash request for at most 500 Documents. Moving shared
  Documents organizes private mappings. Trash requires delete permission
  on every original and a single confirmation for the exact selection.
  Keep stale confirmations visible and disabled even if a refresh empties
  the folder. Refresh document caches using the IDs submitted for deletion.
  Folder menus on Home support rename, move and empty-folder deletion.
- Uploads (Import, Upload folder, file or folder drops) recreate dropped folder
  structure as personal Folders, then upload files sequentially. The pending
  queue lives in `library-upload-queue.ts` outside React state so it survives
  leaving and reopening the Library; do not move it back into component state.
- A mixed drop snapshots each item's filesystem entry or file synchronously:
  files without entries remain in the batch, while directory stubs are never
  uploaded alongside their recursively read contents.
- The sidebar appears beside an opened Document for switching: Back to
  Library, then personal Documents, Shared with me, and the independent
  read-only Meetings list. Wiki is a primary-rail destination with its own
  file sidebar, retaining `/t/:tenantId/library/wiki`.
  My Documents and Shared with me remain document-tree views.
- `LibraryLayout` is a pathless route over `library/*` and `documents/:documentId`
  and alone renders the Library sidebar (on every route except the home), so
  navigation only swaps the content pane. Pages must not render `LibrarySidebar`; open it at phone width through
  `useWorkspaceTree()`.
- My Documents is the current Human owner's real personal Placement tree. Keep
  its multi-level Folder, inline create/rename, tree-local Move, Duplicate,
  import/export, trash/restore, ancestor expansion, active reveal, scroll
  restoration, keyboard, and menu behavior behind the shared tree module.
- Shared with me is a Binding-derived smart view of accessible Documents not
  owned by the current Human. Its optional folder mappings are private to
  that Human and never change ownership or access. Copy to My Documents creates an independent Document through the
  canonical Duplicate command and then opens the new identity.
- Do not expose Favorite controls or views; TeamHub keeps no Favorite records
  or events.
- Create and upload Human-owned Documents into personal Placement even when the
  same transaction creates a Room, Work Item, or Wiki Binding. Agent-owned
  Documents stay out of Human personal trees.
- Opening any Document reuses the unified editor and stable `document_id`; do
  not add a Library-owned authority, second editor, shortcut identity, or
  fallback read.
