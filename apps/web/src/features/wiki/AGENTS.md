# Personal Wiki Surface

- Own the authenticated Human's Tenant-scoped Personal Wiki navigation, output reading, and manual source upload UI. Memory views (Timeline graph, reports, Meetings) live in `features/memory`.
- Call TeamHub through the generated client (`client.api`) and generated Personal Wiki types; do not handwrite URLs or wire DTOs in components.
- Treat the current published Markdown Revision as derived reading state, not source evidence or Agent memory.
- Keep selected output-file identity in the route URL and retain visible source references.
- Preserve published Wiki page references for `useWikiDocumentLinks` to resolve against the source page key. Embedded images still use the file preview snapshot.
- Reuse the Artifact file icon mapping, preview policy, file-type renderers, and shared read-only BlockNote Markdown renderer; do not fork file-type or document-view presentation inside Wiki.
- Published Wiki output and provenance snapshots are always read-only. Human-owned
  Personal Wiki source files may append a new source version through TeamHub;
  they reuse the shared BlockNote visual language but do not become Room
  Documents or bypass Wiki source versioning.
- A Wiki page is a read-only Markdown file Document: open it with the file preview and the knowledge presentation, never a collaboration session.
- Knowledge reading presentation (`knowledge-reading-extension.ts`, `knowledge-document.css`, `read-only-markdown-presentation.ts`, and `room-document-knowledge-presentation.ts`) shares the Profile typography scale (`28px` title, `18px` H2 and Open/Closed item tabs, `14px` body, subheadings, attributes, relations, items, and dates) in unified dark body ink with compact refined bullet lists and no section divider rules: `Change Log` and empty entity sections (`None observed.`) are hidden from readers without mutating stored Markdown or collaborative Y.Docs; `Project Directions` strips the raw `Direction:` prefix and aligns `Last updated` on the heading row; non-empty `Open Items` + `Closed Items` combine into a text-only tab switcher ordered newest first and showing the newest five entries until View more (matching `Interaction History`). Use the page frontmatter `language` to localize canonical section headings, Basic Info keys, metadata and tab titles from the Web catalogs. Keep the English markers for missing or unsupported tags. Interface controls such as View more still follow the interface language.
- Keep the reading pane stationary when switching Wiki documents. Use the same
  delayed skeleton while opening a published page, loading its file preview
  and waiting for a missing language catalog. Mount the reader with the page
  labels ready and reuse loaded catalogs synchronously on later pages.
  Directory clicks and inline links seed the destination's metadata for layout
  only. Opening a page still requires TeamHub to authorize the read.
- Web observes generation state. It does not call LLM Wiki directly or orchestrate compilation.

- Wiki navigation owns Profile, Timeline, Projects, Topics, People, and Companies. Timeline, People
  and Companies are the display labels for the existing `graph`, `contacts` and
  `clients` entries; keep their routes and data keys.
  Wiki routes show the overview and collection pages without a sidebar; the directory
  appears only beside an opened Wiki page and lists that page's own collection,
  following links into other collections, until Back.
  Opened files keep unified Document routes. Keep/Delete are browser-local display
  decisions scoped to the current Account and Tenant (`wiki-display-state.ts`, shared
  with `features/memory`). Filter displayed graph nodes and edges only; never issue
  backend mutations for these decisions.

- The Wiki landing shows its page title. An empty, idle Profile shows an intro once the source list confirms there are no connected accounts or accounts needing reconnection; its choices (accounts when the catalog has any, files) open the same picker as the Sources row, on that pane. The Wiki tab is a Daily report card beside four equal cards (Projects, Topics, People, Companies), spaced as Library's My pages rows. Daily lists its five latest reports as dated rows, the newest with its `Next` line, and ends with them rather than matching the collections' height; each collection lists its first three pages. A card with more lets the next row peek in, faded and inert, and every card with content links View all; cards show no counts. Before anything is written (and no refresh runs), the same cards lead with their section's cover and open its intro, followed by the ways to feed the Wiki; each collection and Daily report likewise show an intro (`wiki-get-started.tsx`) with what will appear and links to what feeds it, in place of empty lists and search. Only the Profile intro links the “How your Wiki learns” guide. Until the data that decides between content and an intro loads, these views draw nothing below their title (a first Wiki build still says it is generating), so they do not flash a loading layout that then turns into an intro.

- Profile timeline renders newest first (ongoing `Present` entries first, then
  finished entries from most recent to oldest) in a Swiss editorial two-column
  grid showing only period, organization (with `· place` when present), and
  role, omitting `description` and `details` on display while keeping the
  stored profile and editor Markdown intact. Render the ongoing period marker
  in the interface language while sorting by the canonical period. When entries carry a structured
  `kind` (`employment` / `education`), `Employment` and `Education` render as
  separate borderless sections (bold `14px` ink subheadings with no horizontal
  dividers, only showing sections that have entries); legacy untyped timelines
  render as one unheaded list without guessing categories from text. The
  Profile reading view uses a two-size typography scale (`18px` section
  headings and `14px` body, timeline, and infobox).
  Legacy upper-bound markers (`≤`, `≦`, `<=`) are stripped on timeline periods
  and date/year upper bounds in prose across both backend read/write and
  frontend render (preserving non-date inequalities in prose), and identical
  start/end years collapse (`2018–2018` → `2018`, `≤2020` / `<=2020` / `–≤2020`
  → `–2020`, `2019–≤2024` → `2019–2024`). Empty periods leave the date column
  blank (and collapse the date column when every timeline entry is undated),
  sorting last in original order.
