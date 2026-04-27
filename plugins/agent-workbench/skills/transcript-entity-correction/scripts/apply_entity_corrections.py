#!/usr/bin/env python3

import argparse
import json
import re
import shutil
from pathlib import Path


def load_json(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def compile_group_pattern(variants: list[str]) -> re.Pattern[str] | None:
    clean = [variant.strip() for variant in variants if str(variant).strip()]
    if not clean:
        return None
    unique = sorted(set(clean), key=len, reverse=True)
    escaped = [re.escape(item) for item in unique]
    return re.compile(r"(?<!\w)(%s)(?!\w)" % "|".join(escaped), flags=re.IGNORECASE)


def approved_groups(receipt: dict) -> list[dict]:
    groups = []
    for group in receipt.get("groups") or []:
        mode = str(group.get("mode") or "").strip().lower()
        approved = group.get("approved")
        if approved is True or mode in {"auto-applied", "accepted", "manual-corrected"}:
            groups.append(group)
    return groups


def apply_groups(text: str, groups: list[dict]) -> tuple[str, list[dict]]:
    applied = []
    updated = text
    for group in groups:
        replacement = str(group.get("replacement") or "")
        variants = [str(item) for item in (group.get("originalVariants") or []) if str(item).strip()]
        if not replacement or not variants:
            continue
        pattern = compile_group_pattern(variants)
        if not pattern:
            continue
        updated, count = pattern.subn(replacement, updated)
        applied.append(
            {
                "groupId": group.get("groupId"),
                "replacement": replacement,
                "originalVariants": variants,
                "count": count,
            }
        )
    return updated, applied


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--receipt", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--backup")
    args = parser.parse_args()

    input_path = Path(args.input).expanduser().resolve()
    receipt_path = Path(args.receipt).expanduser().resolve()
    output_path = Path(args.output).expanduser().resolve()
    backup_path = Path(args.backup).expanduser().resolve() if args.backup else None

    source_text = input_path.read_text(encoding="utf-8", errors="replace")
    receipt = load_json(receipt_path)
    groups = approved_groups(receipt)
    corrected, applied = apply_groups(source_text, groups)

    output_path.parent.mkdir(parents=True, exist_ok=True)
    if backup_path:
        backup_path.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(input_path, backup_path)
    output_path.write_text(corrected, encoding="utf-8")

    print(
        json.dumps(
            {
                "inputPath": str(input_path),
                "receiptPath": str(receipt_path),
                "outputPath": str(output_path),
                "backupPath": str(backup_path) if backup_path else "",
                "appliedGroups": applied,
                "appliedGroupCount": len(applied),
            },
            indent=2,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
