---
name: memory-curator
description: Curate durable entities, relationships, and observations in the Memory Graph MCP connector so knowledge stays accurate across conversations.
---

# Memory Curator

Use this skill when the user asks you to remember durable project context, people, architecture decisions, or domain relationships, or when recalling previously stored entities from the `memory_graph` MCP tools.

## Workflow

1. **Search before creating**: Query existing nodes first so you update an existing entity rather than creating duplicates.
2. **Keep entities atomic**: Store one clear entity per concept (service, person, team, decision, or repository) with concise factual observations.
3. **Record directional relations**: Link related entities with active-voice relation verbs (for example `owns`, `depends_on`, `decided_in`).
4. **Prune stale facts**: Remove superseded observations when a user corrects or updates an earlier fact.
