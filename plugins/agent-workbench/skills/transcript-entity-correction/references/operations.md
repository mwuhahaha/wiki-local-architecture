# Transcript Entity Correction Operations

## Purpose

This skill is a post-transcription repair layer for named entities, not a general rewrite tool.

It is designed for:

- long transcripts
- transcript-derived article drafts
- repeated noisy mentions of the same people, tools, companies, and titles

## Priority resources

On explicit runs, ask once before broader search:

- `Any priority resources I should search before general web search?`

Accepted resource types:

- URLs
- local file paths
- internal wiki pages
- pasted text blocks

If none are provided, continue normally.

## Search order

1. user-provided priority resources
2. local repo/wiki material
3. primary sources on the web
4. broader fallback search

## Why paired-context search matters

Searching for a likely person name plus a likely tool/company name is often stronger than searching either alone.

Example:

- noisy transcript candidate person
- noisy transcript candidate tool
- role/title from nearby context

Together these often resolve to a speaker page, company page, or talk listing even if each token is slightly wrong.

## Explicit-run policy

Ask once:

1. `Any priority resources I should search before general web search?`
2. `Should I auto-apply very high-confidence corrections, or review every replacement group with you?`

If auto-apply is not allowed:

- review every replacement group with the human
- allow:
  - accept proposed replacement
  - reject
  - manual correction

If auto-apply is allowed:

- auto-apply only very high-confidence groups
- review lower-confidence groups with the human

## Background/application policy

- do not prompt
- use passed priority resources if present
- otherwise follow the default source order
- auto-apply according to configured thresholds
- always emit an auditable receipt

## Recommended confidence bands

- `very-high`
  - strong multi-source support
  - repeated transcript mentions cluster cleanly
  - role/company/event context aligns
  - safe for explicit auto-apply when allowed
- `high`
  - strong support but some residual ambiguity
  - safe for automatic/background runs with receipt
  - review in explicit runs unless operator said to be aggressive
- `medium`
  - plausible but should be reviewed
- `low`
  - keep unresolved unless human overrides

## Receipt shape

Suggested keys:

```json
{
  "inputPath": "/tmp/transcript.txt",
  "outputPath": "/tmp/transcript.corrected.txt",
  "groups": [
    {
      "groupId": "tool-kodo-001",
      "entityType": "tool",
      "originalVariants": ["Code-o", "Kodo", "Kodoe"],
      "replacement": "Kodo",
      "confidence": "very-high",
      "mode": "auto-applied",
      "evidence": [
        "Speaker intro names Kodo directly",
        "Role context matches Kodo platform description"
      ],
      "sources": [
        "https://example.com/speaker-page",
        "https://example.com/company-page"
      ]
    }
  ],
  "unresolvedGroups": [],
  "revertMap": [
    {
      "replacement": "Kodo",
      "restoreVariants": ["Code-o", "Kodo", "Kodoe"]
    }
  ]
}
```

## Bundled helper use

Use the bundled apply script only after the replacement groups are approved or the automation policy allows apply.

The helper is deterministic and should not invent replacements. Its job is:

- read a review receipt
- apply approved grouped replacements
- write corrected output
- optionally write a backup

## What not to do

- do not silently rewrite names with no evidence
- do not use only one noisy line when repeated mentions disagree
- do not prefer broad search over higher-quality local or primary sources
