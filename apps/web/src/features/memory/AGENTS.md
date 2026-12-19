# Personal Memory Surface

- Own the authenticated Human's Tenant-scoped Memory views: Daily and Weekly
  reports (editorial vertical stream, minimalist single-month/single-year
  click-to-open heatmap, and full-height right-side reading drawer with
  slide-out contents), and Meetings (calendar, reader, audio). Personal Wiki
  navigation in `features/wiki` links here.
- Call TeamHub through the generated client (`client.api`) and generated
  Memory types; do not handwrite URLs or wire DTOs in components.
- Meetings, reports and graph entries are read-only derived reading state, not
  source evidence. Deleting a meeting hides it from Meetings for everyone in
  the Space through TeamHub's
  `DELETE /v0/tenants/{tenantId}/me/meetings/{captureSessionId}` and preserves
  the recording and transcript. Web observes Memory generation state; it does
  not call the Memory service directly or orchestrate generation.
- Timeline is the display label for the existing `graph` entry; keep its route
  and data key. Keep/Delete stay browser-local display decisions through
  `features/wiki/wiki-display-state.ts`: filter displayed graph nodes and edges
  only and never issue backend mutations for them.
- `meeting-page.css` and `wiki-knowledge-graph.css` predate the Web rule
  against feature-level `.css`; do not add more.
