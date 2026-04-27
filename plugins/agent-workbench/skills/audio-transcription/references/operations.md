# Audio Transcription Operations

This skill exists because a plain `whisper-cli -f file.wav` run was not operationally strong enough for long recordings.

## Hard lessons from this repo

1. Session survival matters.

- A parent shell or agent session can die while chunk workers are still in flight.
- Interactive runs therefore need an explicit detach decision.
- Background/application runs should not depend on that prompt; they should run durably by default.

2. Duration changes the execution plan.

- Files over `40 minutes` should be chunked automatically.
- Long recordings should not be treated like a single foreground command if resumability matters.

3. Empty chunk outputs are not success.

- A previous batch incorrectly counted an empty `.txt` chunk as complete.
- Completion must require a non-empty transcript artifact.

4. Parent elapsed time can poison ETA.

- If a job stalls overnight or the parent dies, naive elapsed time produces useless ETAs.
- ETA should be recomputed from actual completed chunks in the current active run window.

5. One chunk failure should not wipe out the whole run.

- Per-chunk logs matter.
- Failed chunks must be tracked explicitly so the final transcript can still be assembled from successful work and retried later.

6. Audio normalization helps.

- Converting to `16 kHz` mono WAV reduces compatibility issues and stabilizes the provider input shape.
- This does not improve content quality; it makes the file easier for the transcriber to consume consistently.

## Current provider

- Implemented today: `whisper.cpp`
- Expected repo paths:
  - binary: `<repo>/scripts/whisper.cpp/build/bin/whisper-cli`
  - model: `<repo>/scripts/whisper.cpp/models/ggml-small.en.bin`
- Required runtime detail:
  - set `LD_LIBRARY_PATH` to include:
    - `<repo>/scripts/whisper.cpp/build/src`
    - `<repo>/scripts/whisper.cpp/build/ggml/src`

## Recommended artifacts in `/tmp`

- `<run-id>/normalized.wav`
- `<run-id>/chunks/chunk_000.wav`
- `<run-id>/out/chunk_000.txt`
- `<run-id>/out/logs/chunk_000.log`
- `<run-id>/progress.log`
- `<run-id>/receipt.json`
- `<run-id>/run.pid`
- `<run-id>/run.lock`
- final transcript path outside or inside the run root, depending on caller preference

## Interactive status cadence

- ETA `> 1 hour`: every `10 minutes`
- ETA `<= 1 hour`: every `5 minutes`
- ETA `<= 10 minutes`: every `1 minute`

## Suggested caller behavior

- Use this skill for local audio transcription.
- Use the YouTube skill only for acquisition and transcript recovery from YouTube-specific mechanisms.
- Once a durable local audio file exists, hand off to this skill instead of duplicating chunking/progress/detach logic elsewhere.
