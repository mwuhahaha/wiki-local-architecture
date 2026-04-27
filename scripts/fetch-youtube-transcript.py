#!/usr/bin/env python3

import json
import sys
from urllib.parse import parse_qs, urlparse

from youtube_transcript_api import YouTubeTranscriptApi


def extract_video_id(value: str) -> str:
    parsed = urlparse(value)
    if parsed.netloc.endswith("youtu.be"):
        return parsed.path.strip("/")
    query = parse_qs(parsed.query)
    return (query.get("v") or [""])[0]


def main() -> int:
    url = sys.argv[1] if len(sys.argv) > 1 else ""
    video_id = extract_video_id(url)
    if not video_id:
        print(json.dumps({"transcript": ""}))
        return 0

    try:
        transcript = YouTubeTranscriptApi().fetch(video_id, languages=["en"])
        text = " ".join(snippet.text.strip() for snippet in transcript if snippet.text.strip())
        print(json.dumps({"transcript": text}))
        return 0
    except Exception:
        print(json.dumps({"transcript": ""}))
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
