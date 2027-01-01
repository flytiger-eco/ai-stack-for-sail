#!/usr/bin/env python3
"""Check that localized documentation preserves source structure and code."""

from __future__ import annotations

import json
import re
import sys
from collections import Counter
from pathlib import Path

WEBSITE = Path(__file__).resolve().parent.parent
SOURCE = WEBSITE / "docs"
TARGET = (
    WEBSITE
    / "i18n"
    / "zh-CN"
    / "docusaurus-plugin-content-docs"
    / "current"
)

FENCED_CODE = re.compile(
    r"^(?P<indent> {0,3})```[^\n]*\n.*?^(?P=indent)```[ \t]*$",
    re.MULTILINE | re.DOTALL,
)
INLINE_CODE = re.compile(r"`[^`\n]+`")
LINK_DESTINATION = re.compile(r"(?<=\]\()[^)]+(?=\))")
HEADING = re.compile(r"^(#{1,6})\s+(.*)$", re.MULTILINE)
CJK = re.compile(r"[\u3400-\u9fff]")


def relative_markdown_files(root: Path) -> set[Path]:
    return {path.relative_to(root) for path in root.rglob("*.md")}


def heading_structure(text: str) -> list[tuple[int, str]]:
    text = FENCED_CODE.sub("", text)
    return [
        (
            len(match.group(1)),
            re.match(r"^(\d+(?:\.\d+)*\.?)", match.group(2)).group(1)
            if re.match(r"^(\d+(?:\.\d+)*\.?)", match.group(2))
            else "",
        )
        for match in HEADING.finditer(text)
    ]


def main() -> int:
    errors: list[str] = []
    source_files = relative_markdown_files(SOURCE)
    target_files = relative_markdown_files(TARGET)

    for path in sorted(source_files - target_files):
        errors.append(f"missing Chinese document: {path}")
    for path in sorted(target_files - source_files):
        errors.append(f"Chinese document has no English source: {path}")

    for relative_path in sorted(source_files & target_files):
        source_text = (SOURCE / relative_path).read_text(encoding="utf-8")
        target_text = (TARGET / relative_path).read_text(encoding="utf-8")
        label = str(relative_path)

        comparisons = [
            (
                FENCED_CODE.findall(source_text),
                FENCED_CODE.findall(target_text),
                "fenced code blocks differ",
            ),
            (
                Counter(INLINE_CODE.findall(FENCED_CODE.sub("", source_text))),
                Counter(INLINE_CODE.findall(FENCED_CODE.sub("", target_text))),
                "inline code spans differ",
            ),
            (
                Counter(LINK_DESTINATION.findall(source_text)),
                Counter(LINK_DESTINATION.findall(target_text)),
                "Markdown link destinations differ",
            ),
            (
                heading_structure(source_text),
                heading_structure(target_text),
                "heading levels or numeric prefixes differ",
            ),
        ]
        for source_items, target_items, message in comparisons:
            if source_items != target_items:
                errors.append(f"{label}: {message}")

        if not CJK.search(target_text):
            errors.append(f"{label}: no simplified Chinese text found")

    current_json = TARGET.parent / "current.json"
    if not current_json.is_file():
        errors.append("missing sidebar translations: current.json")
    else:
        translations = json.loads(current_json.read_text(encoding="utf-8"))
        for category in SOURCE.rglob("_category_.json"):
            metadata = json.loads(category.read_text(encoding="utf-8"))
            label = metadata["label"]
            matches = [
                value
                for key, value in translations.items()
                if key.endswith(f"category.{label}")
            ]
            if not matches:
                errors.append(f"missing sidebar category translation: {label}")
            elif any(not CJK.search(item["message"]) for item in matches):
                errors.append(f"untranslated sidebar category: {label}")

    if errors:
        print("Chinese documentation checks failed:", file=sys.stderr)
        for error in errors:
            print(f"- {error}", file=sys.stderr)
        return 1

    print(
        f"Chinese documentation checks passed for {len(source_files)} documents. "
        "Code blocks, inline code, links, headings, and sidebar labels are consistent."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
