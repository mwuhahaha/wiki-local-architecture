---
name: youtube-url-import-orchestrator
description: Run a durable end-to-end YouTube URL import with monitored worker subprocesses for download, transcription, cleanup, entity correction, routing, and final wiki ingest through the existing application create-with-ai flow.
---

# YouTube URL Import Orchestrator

Use this skill when:

- a YouTube URL should be ingested end to end
- the run should be durable, resumable, and inspectable from `/tmp`
- the caller needs final integration into the wiki instead of only transcript artifacts

Do not use this skill when:

- the caller only needs transcript recovery; use `youtube-audio-transcript`
- the caller only needs local audio transcription; use `audio-transcription`
- the caller only needs transcript cleanup or entity correction in isolation

Primary runner:

- `scripts/run_youtube_import_orchestrator.py`

Core responsibilities:

1. accept YouTube URL input
2. create or resume durable state under `/tmp/youtube-import-<video-id>/`
3. monitor bounded worker subprocesses and keep the orchestrator as the durable source of truth
4. run download, transcription, cleanup, entity correction, project routing, and final wiki ingest
5. hand final content into the existing app `create-with-ai` path instead of bypassing it

Expected command shape:

```bash
python3 plugins/agent-workbench/skills/youtube-url-import-orchestrator/scripts/run_youtube_import_orchestrator.py \
  "https://www.youtube.com/watch?v=VIDEO_ID" \
  --server-base-url http://127.0.0.1:3080
```

Success condition:

- the run leaves durable state files and progresses to `finalized`
- final wiki integration happens through the existing application ingest flow
- callers can inspect `state.json`, `progress.log`, and `receipt.json`
