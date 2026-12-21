# Session Evidence Adaptation

Write additions in the output language, keeping `[[source:<raw_ref>]]` citations exact and literal so the application can resolve and validate them. The product reader automatically strips rendered citations from the user view, so including `[[source:<raw_ref>]]` preserves provenance without cluttering the final reading surface.

- Both the opening overview paragraph (before the first `###` heading) AND every `###` block in `Meeting Notes` must contain at least one `[[source:<raw_ref>]]` citation inside its text (not only in the heading), even when the Session has only one source.
- When `Meeting Notes` degrades to plain prose or 1-3 bullets without `###` headings (for a fragmentary or short recording), the body must still include at least one `[[source:<raw_ref>]]` citation. Use an empty string only when there is genuinely no substantive content.
- Do not substitute frontmatter `source_refs`, another block's citation, or a single citation at the end of the entire note. Citations must point to a selected source that actually supports the block; markers inside code examples do not count. Validation rejects blocks that lack citations.
- Never write literal `[R1]` labels or raw `teamhub://` URLs; always use `[[source:<raw_ref>]]`.
- A recording cites its transcript.

## Fact Coverage Before Compression

- Read every supplied source through its actual end; a bounded file read is not proof of EOF.
- Cut filler and verbal repetition, never substantive facts, constraints, boundaries, rejected options and their reasons, or closing arrangements.
- Preserve paired metrics (latency + throughput, price + specification), clear subjects and units, approximation qualifiers, and separate averages vs. single observations vs. targets vs. estimates—in clean working-note prose, never as Markdown tables.
- Keep speaker, mentioned person, and represented Human separate. Attribute Agent explanations and recommendations to the Agent; never turn them into user beliefs or verified facts.
- For every event or deadline, anchor relative dates against the meeting date (never the generation date). Keep the original wording alongside the resolved date when unambiguous; keep ambiguity intact when it is not.
