---
name: transcript-entity-correction
description: Review long transcripts or transcript-derived drafts, resolve likely mistakes in people, tool, company, product, talk-title, and event/session names using local context plus primary-source-first web search, then produce grouped correction proposals, optional high-confidence auto-apply, and receipts for audit or revert.
---

# Transcript Entity Correction

Use this skill when:

- a long transcript or transcript-derived article likely contains misspelled names
- speaker names, tool names, company names, or talk titles need verification
- the right correction depends on both local context and external sources

Do not use this skill when:

- the file is not transcript-like and does not contain entity resolution problems
- the caller only wants grammar cleanup or summary writing
- the caller already has an approved correction map and only needs deterministic apply; use the bundled script directly

Primary bundled helper:

- `scripts/apply_entity_corrections.py`

Read when you need the operational policy or receipt shape:

- `references/operations.md`

Core workflow:

1. segment the transcript or draft into reviewable chunks with overlap
2. extract uncertain entities:
   - people
   - tools
   - companies
   - products
   - talk titles
   - event/session names
3. cluster repeated variants into replacement groups:
   - example: `Code-o`, `Kodo`, `Kodoe`
4. use local context first to infer likely roles and relationships
5. if the run is explicit, ask once at the start:
   - `Any priority resources I should search before general web search?`
   - `Should I auto-apply very high-confidence corrections, or review every replacement group with you?`
6. search in this order:
   - user-provided priority resources
   - local repo/wiki artifacts
   - primary web sources
   - broader fallback search
7. build correction proposals with evidence, not silent guesses
8. apply only according to the chosen run mode and confidence policy
9. emit a receipt that explains what changed, why, and how to revert

Search strategy rules:

1. Prefer paired-context searches over isolated tokens.
2. When possible, combine:
   - person candidate
   - tool/company/product candidate
   - role/title
   - event or conference name
3. Even when both entity strings are imperfect, their co-occurrence can surface the right result.
4. Prefer primary sources first:
   - event agendas
   - speaker rosters
   - official company pages
   - project docs
   - GitHub orgs/repos
5. Use broader web search only when primary sources are sparse or ambiguous.

Interactive review rules:

- If explicit run and auto-apply is **not** allowed:
  - review each replacement group with the human
  - the human can:
    - accept the proposed correction
    - reject it
    - provide the correct text manually
- If explicit run and auto-apply **is** allowed:
  - auto-apply only very high-confidence groups
  - review lower-confidence groups with the human
- If background/application run:
  - do not prompt
  - apply corrections automatically according to the configured thresholds
  - always write a receipt detailed enough for audit and revert

Required outputs:

- corrected text or corrected output path
- grouped replacement table with:
  - `groupId`
  - `originalVariants`
  - `replacement`
  - `entityType`
  - `confidence`
  - `evidence`
  - `sources`
- unresolved or low-confidence groups
- apply receipt with enough detail to revert

Operational rules:

1. Do not silently normalize uncertain entities without evidence.
2. Preserve grouped reasoning. Replacing one instance of `Kodo` but leaving `Code-o` unresolved is not sufficient when they clearly refer to the same thing.
3. Use repeated mentions as stronger evidence than a single noisy line.
4. Speaker introductions are especially valuable because they often pair:
   - person name
   - role
   - company/tool
5. Keep auditability in the receipt, not inline in the cleaned text.
6. When the user provides priority resources, search them before general web search.
7. If the user provides none, continue normally without blocking.

Expected command shape for deterministic apply after review:

```bash
python3 plugins/agent-workbench/skills/transcript-entity-correction/scripts/apply_entity_corrections.py \
  --input /tmp/transcript.txt \
  --receipt /tmp/entity-correction-receipt.json \
  --output /tmp/transcript.corrected.txt
```

Success condition:

- the caller receives a corrected transcript or draft plus a receipt that clearly shows:
  - what groups were changed
  - what evidence supported each change
  - what remained unresolved
  - how to revert the applied replacements
