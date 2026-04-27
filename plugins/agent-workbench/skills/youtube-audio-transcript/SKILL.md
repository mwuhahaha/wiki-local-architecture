---
name: youtube-audio-transcript
description: Fetch transcript-backed metadata for a YouTube URL in this repo using a layered fallback: transcript API helper, caption-track fetch, yt-dlp with browser cookies and JS challenge solving, ffmpeg audio preparation, and delegated local transcription through the audio-transcription skill.
---

# YouTube Audio Transcript

Use this skill when:

- a YouTube URL in this repo needs transcript-backed analysis or page updates
- the lightweight transcript fetch paths have failed or returned empty
- you need the repo's browser-authenticated fallback workflow instead of guessing from title/description alone

Do not use this skill when:

- the source is not a YouTube URL
- title/description-level metadata is enough and no transcript-backed claims are needed
- you only need to inspect an existing local transcript file

Primary bundled script:

- `scripts/fetch_youtube_transcript_bundle.py`

Read first when you need the exact mechanics or troubleshooting guidance:

- `references/limitations-and-recovery.md`

Default recovery order:

1. `scripts/fetch-youtube-transcript.py`
2. direct watch-page fetch plus `captionTracks` extraction
3. direct caption/timedtext fetch in multiple formats (`json3`, `vtt`, XML-like timedtext)
4. updated `yt-dlp` subtitle export with browser cookies and JS challenge solving
5. updated `yt-dlp` media download with browser cookies and JS challenge solving
6. `ffmpeg` conversion to `16 kHz` mono WAV
7. handoff to `audio-transcription` for local transcription

Required behavior:

1. Prefer the layered workflow already proven in this repo:
   - repo-local helper script `scripts/fetch-youtube-transcript.py`
   - direct watch-page caption-track extraction when usable
   - updated `yt-dlp` with:
     - `--remote-components ejs:github`
     - `--js-runtimes node`
     - `--cookies-from-browser chrome`
     - `--extractor-args "youtube:player_client=web"`
   - `ffmpeg` conversion to `16 kHz` mono WAV
   - handoff to `audio-transcription` for the local transcription phase
2. Preserve transcript provenance. Make it explicit whether text came from:
   - transcript API helper
   - caption tracks
   - yt-dlp subtitle export
   - whisper.cpp from downloaded media via `audio-transcription`
3. Return structured JSON only when used as a data-fetch worker.
4. If a path fails because YouTube blocks or rate-limits it, fall through to the next path instead of inventing content.
5. Keep temporary files in `/tmp` and clean them up when practical.
6. Do not duplicate local chunking, progress, or detach logic here. Once local audio exists, delegate to `audio-transcription`.

Output contract:

- `transcript`: final recovered transcript text or empty string
- `transcriptSource`: one of:
  - `youtube-transcript-api-helper`
  - `caption-track-json3`
  - `caption-track-xml`
  - `caption-track-vtt`
  - `yt-dlp-auto-subs`
  - `whisper.cpp`
- `notes`: compact human-readable failure/empty hints
- `diagnostics`:
  - `environment`: resolved tool paths and versions
  - `captionTrackCount`
  - `downloadedMediaDurationSec` when media download succeeded
  - `attemptedSteps`: ordered step records with:
    - `name`
    - `status` (`success`, `empty`, `failed`)
    - `detail`
    - `durationMs`
    - transcript source/char count when relevant
  - `finalTranscriptSource`
  - `finalTranscriptChars`
  - `success`

Operational rules:

- Treat YouTube title/description metadata as insufficient for transcript-backed claims.
- If the helper/API path fails, capture the exact reason when available. In this repo we have already seen:
  - `youtube_transcript_api._errors.IpBlocked`
  - `HTTP 429 Too Many Requests`
  - visible `captionTracks` in watch-page HTML but empty `api/timedtext` bodies
  - `yt-dlp` failures from very old builds that cannot solve current YouTube player JS
  - yt-dlp subtitle export blocked by missing subtitles PO tokens
- Do not stop at the first partial success. A watch page can expose metadata and even `captionTracks` while still withholding actual transcript text.
- Prefer reusing already-downloaded `/tmp` media when it exists instead of forcing another YouTube request.
- If a media file is several hours long, note the likely wall-clock cost of full whisper before starting, but continue when the caller explicitly wants the whole run.

What we learned in this repo:

- Basic network reachability is not enough. We confirmed cases where:
  - DNS to `youtube.com` worked
  - `curl -I https://www.youtube.com` returned `HTTP/2 200`
  - but transcript access was still blocked by YouTube and old downloader logic still failed
- The old system `yt-dlp` here (`2022.04.08`) was too old for current YouTube extraction and produced errors like:
  - `Unable to extract Initial JS player n function name`
  - uploader-id extraction failures
  - player API / JS challenge failures
- Updating to a current `yt-dlp` and enabling challenge solving changed the outcome materially.
- Browser cookies matter. The working shape in this repo became:
  - `~/.local/bin/yt-dlp`
  - `--cookies-from-browser chrome`
  - `--remote-components ejs:github`
  - `--js-runtimes node`
  - `--extractor-args "youtube:player_client=web"`
- Even with that, subtitle export can still fail because some web-client subtitles require a PO token. When that happens, media download plus `audio-transcription` remains the durable fallback.

When to use each path:

- Helper script first:
  - fastest path
  - best when YouTube is not blocking this IP
- Caption-track scrape second:
  - useful when the watch page exposes `captionTracks`
  - but verify actual timedtext payloads are non-empty before trusting it
- yt-dlp subtitle export third:
  - use when captions probably exist but direct timedtext fetches are empty or blocked
  - requires current `yt-dlp`, cookies, JS runtime, and remote challenge components
- yt-dlp media + local transcription last:
  - use when transcript endpoints and subtitle export fail
  - also use when you need deterministic repo-local recovery independent of YouTube caption availability
  - let `audio-transcription` own normalization, chunking, resumability, and progress behavior once the local audio file exists

Expected commands:

```bash
python3 scripts/fetch-youtube-transcript.py "<youtube-url>"

~/.local/bin/yt-dlp \
  --remote-components ejs:github \
  --js-runtimes node \
  --cookies-from-browser chrome \
  --extractor-args "youtube:player_client=web" \
  --skip-download \
  --write-auto-subs \
  --sub-langs en \
  --sub-format json3 \
  "<youtube-url>"

~/.local/bin/yt-dlp \
  --remote-components ejs:github \
  --js-runtimes node \
  --cookies-from-browser chrome \
  --extractor-args "youtube:player_client=web" \
  -f 18 \
  --no-playlist \
  -o "/tmp/source.%(ext)s" \
  "<youtube-url>"

ffmpeg -y -i /tmp/source.mp4 -ar 16000 -ac 1 /tmp/source_16k.wav

python3 plugins/agent-workbench/skills/audio-transcription/scripts/run_audio_transcription.py \
  /tmp/source_16k.wav \
  --provider whisper.cpp \
  --mode background \
  --no-detach
```

If a supposedly transcript-ready path still returns empty:

- inspect the raw watch page for `captionTracks`
- inspect the raw timedtext response body, not just the status code
- confirm you are using the updated `~/.local/bin/yt-dlp`, not the older system binary
- add browser cookies
- add a JS runtime (`node`)
- add remote challenge components (`ejs:github`)
- if subtitle export still says subtitles are missing or requires a PO token, switch to media download + `audio-transcription`

Success condition:

- the caller receives a JSON bundle with metadata plus either:
  - a non-empty transcript
  - or an explicit failure note describing why transcript retrieval still failed
