#!/usr/bin/env python3

import argparse
import json
import re
from pathlib import Path


STAGE_RULES = [
    {
        "groupId": "blank-audio-markers",
        "kind": "remove",
        "description": "Remove explicit blank-audio markers.",
        "pattern": r"(?i)(?:\[\s*blank_audio\s*\]|\[\s*blank audio\s*\]|\(\s*blank audio\s*\))",
        "replacement": "",
    },
    {
        "groupId": "applause-markers",
        "kind": "remove",
        "description": "Remove applause markers.",
        "pattern": r"(?i)(?:\[\s*applause\s*\]|\(\s*applause\s*\)|\(\s*audience applause\s*\))",
        "replacement": "",
    },
    {
        "groupId": "laughter-markers",
        "kind": "remove",
        "description": "Remove laughter markers.",
        "pattern": r"(?i)(?:\[\s*laughter\s*\]|\(\s*laughter\s*\)|\(\s*audience laughs?\s*\)|\(\s*laughs?\s*\))",
        "replacement": "",
    },
    {
        "groupId": "music-markers",
        "kind": "remove",
        "description": "Remove music markers.",
        "pattern": r"(?i)(?:\[\s*(?:music|upbeat music|instrumental music)\s*\]|\(\s*(?:music|upbeat music|instrumental music)\s*\))",
        "replacement": "",
    },
    {
        "groupId": "subtitle-speaker-noise",
        "kind": "remove",
        "description": "Remove isolated subtitle speaker-noise markers.",
        "pattern": r"(?i)(?:\[\s*(?:inaudible|unintelligible|foreign)\s*\])",
        "replacement": "",
    },
]

PHRASE_RULES = [
    {
        "groupId": "musical-note-glyphs",
        "kind": "replace",
        "description": "Remove isolated musical-note glyphs used as subtitle noise.",
        "pattern": r"[♪♫]+",
        "replacement": "",
    },
]

UNRESOLVED_PATTERNS = [
    r"(?i)\[\s*inaudible\s*\]",
    r"(?i)\[\s*unintelligible\s*\]",
]


def collect_examples(text: str, pattern: re.Pattern[str], limit: int = 3) -> list[str]:
    examples = []
    for match in pattern.finditer(text):
        value = match.group(0).strip()
        if value and value not in examples:
            examples.append(value)
        if len(examples) >= limit:
            break
    return examples


def normalize_whitespace(text: str) -> str:
    text = re.sub(r"[ \t]+\n", "\n", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    text = re.sub(r" {2,}", " ", text)
    return text.strip() + "\n"


def apply_group_rules(source_text: str, rules: list[dict]) -> tuple[str, list[dict]]:
    updated = source_text
    groups = []
    for rule in rules:
        pattern = re.compile(rule["pattern"])
        examples = collect_examples(updated, pattern)
        updated, count = pattern.subn(rule["replacement"], updated)
        if count:
            groups.append(
                {
                    "groupId": rule["groupId"],
                    "kind": rule["kind"],
                    "description": rule["description"],
                    "replacement": rule["replacement"],
                    "count": count,
                    "examples": examples,
                }
            )
    return updated, groups


def collect_unresolved(text: str) -> list[dict]:
    unresolved = []
    for idx, raw_pattern in enumerate(UNRESOLVED_PATTERNS, start=1):
        pattern = re.compile(raw_pattern)
        matches = collect_examples(text, pattern, limit=5)
        if matches:
            unresolved.append(
                {
                    "itemId": f"unresolved-{idx}",
                    "pattern": raw_pattern,
                    "examples": matches,
                }
            )
    return unresolved


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--receipt", required=True)
    args = parser.parse_args()

    input_path = Path(args.input).expanduser().resolve()
    output_path = Path(args.output).expanduser().resolve()
    receipt_path = Path(args.receipt).expanduser().resolve()

    source_text = input_path.read_text(encoding="utf-8", errors="replace")

    updated, stage_groups = apply_group_rules(source_text, STAGE_RULES)
    updated, phrase_groups = apply_group_rules(updated, PHRASE_RULES)
    cleaned = normalize_whitespace(updated)
    unresolved = collect_unresolved(cleaned)

    output_path.parent.mkdir(parents=True, exist_ok=True)
    receipt_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(cleaned, encoding="utf-8")

    receipt = {
        "inputPath": str(input_path),
        "outputPath": str(output_path),
        "groups": stage_groups + phrase_groups,
        "groupCount": len(stage_groups) + len(phrase_groups),
        "unresolvedItems": unresolved,
        "unresolvedCount": len(unresolved),
    }
    receipt_path.write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(receipt, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
