---
name: transcript-cleanup
description: Clean transcript stage directions and other high-confidence non-entity noise while preserving the raw transcript, producing a cleaned derivative, and writing an auditable grouped cleanup receipt.
---

# Transcript Cleanup

Use this skill when:

- a transcript needs non-entity cleanup after transcription
- stage directions like `[BLANK_AUDIO]`, applause, laughter, music, or subtitle noise should be removed or normalized
- the caller needs a cleaned derivative plus an auditable receipt

Do not use this skill when:

- the transcript needs name, company, tool, or title correction; use `transcript-entity-correction`
- the caller wants grammar rewriting or summarization
- the raw transcript should be overwritten in place

Primary bundled helper:

- `scripts/cleanup_transcript.py`

Core workflow:

1. keep the raw transcript unchanged
2. create a cleaned derivative
3. remove or normalize deterministic stage-direction noise only
4. apply only a tiny allowlist of high-confidence non-entity phrase fixes
5. emit a grouped cleanup receipt with counts, examples, and unresolved items

Required behavior:

1. Preserve the original transcript file unchanged.
2. Restrict automatic cleanup to high-confidence non-entity fixes.
3. Group repeated cleanup operations in the receipt instead of listing every occurrence separately.
4. Keep unresolved or ambiguous items in the receipt rather than guessing.
5. Return structured JSON when used as a worker script.

Expected command shape:

```bash
python3 plugins/agent-workbench/skills/transcript-cleanup/scripts/cleanup_transcript.py \
  --input /tmp/transcript.txt \
  --output /tmp/transcript.cleaned.txt \
  --receipt /tmp/transcript-cleanup-receipt.json
```

Success condition:

- the caller gets a cleaned transcript path plus a receipt showing:
  - grouped removals/replacements
  - counts and examples
  - unresolved items
  - raw input path and cleaned output path
