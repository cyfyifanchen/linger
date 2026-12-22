# Knowledge Format

Knowledge Format provides shared YAML-based parsing and serialization helpers for knowledge documents, reused by Memory, the Wiki and other knowledge code.

Wiki Markdown uses canonical English section and field markers. The `language`
tag in page frontmatter governs future prose and selects the Web translations
for these markers. Untagged pages keep their original labels.

The package has no AGENTS.md of its own; commands are the `scripts` in `package.json`, and general conventions are in the root [AGENTS.md](../../AGENTS.md).
