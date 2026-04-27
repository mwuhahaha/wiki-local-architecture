---
name: audio-transcription
description: Transcribe a local audio file in this repo with a durable, resumable workflow that can normalize audio, auto-chunk anything over 40 minutes, survive session exit when requested, emit regular progress updates, and run today on whisper.cpp while staying structured for future providers.
---

# Audio Transcription

Use this skill when:

- a local audio file needs transcription
- the run may be long enough that resumability, detachment, or progress reporting matters
- the caller needs a stable local workflow instead of a one-shot `whisper-cli` command

Do not use this skill when:

- the input is a video file that still needs audio extraction
- the caller only needs a YouTube fetch path; use the YouTube skill first, then hand off the local audio to this skill
- an existing transcript file is already present and no retranscription is needed

Primary bundled script:

- `scripts/run_audio_transcription.py`

Read when you need the operational details or failure recovery guidance:

- `references/operations.md`

Default workflow:

1. validate that the input is local audio, not video
2. probe duration and estimate runtime
3. normalize to `16 kHz` mono WAV when that will make transcription more reliable
4. if duration exceeds `40 minutes`, split into chunks automatically
5. resume from existing non-empty chunk outputs when present
6. transcribe with the configured provider
7. assemble the final transcript in order
8. emit a structured result with diagnostics, progress paths, and any failed chunks

Mode rules:

- Interactive runs:
  - prompt: `Run detached and continue even if this session stops?`
  - if the operator says yes, launch a detached child and keep writing progress to durable files in `/tmp`
  - print progress on this cadence:
    - ETA over `1 hour`: every `10 minutes`
    - ETA under `1 hour`: every `5 minutes`
    - ETA under `10 minutes`: every `1 minute`
  - print a funny ASCII celebration at the end
- Background/application runs:
  - do not prompt
  - automatically run in a durable background-friendly shape
  - write progress, pid, lock, and optional receipt files without depending on the parent agent staying alive
  - if a caller needs inline worker behavior without a second detach hop, use `--no-detach`

Operational rules:

1. Keep the provider surface abstract even though only `whisper.cpp` is implemented now.
2. Treat audio normalization as separate from source acquisition:
   - this skill can transform audio into a more transcribable format
   - it does **not** extract audio from video
3. Use `/tmp` for run state by default:
   - normalized audio
   - chunk files
   - per-chunk logs
   - progress log
   - pid/lock files
   - final transcript
4. Count only non-empty chunk outputs as complete.
5. One failed chunk must not silently erase the rest of the run. Record failures and continue where possible.
6. ETA should be based on live completed work, not stale wall-clock from a paused or interrupted parent session.
7. Return structured JSON when used as a worker script.

Expected command shape:

```bash
python3 plugins/agent-workbench/skills/audio-transcription/scripts/run_audio_transcription.py \
  /tmp/source.wav \
  --mode interactive \
  --provider whisper.cpp
```

Inline worker shape for application-to-skill delegation:

```bash
python3 plugins/agent-workbench/skills/audio-transcription/scripts/run_audio_transcription.py \
  /tmp/source.wav \
  --mode background \
  --no-detach \
  --provider whisper.cpp
```

Success condition:

- the caller gets a transcript file plus structured diagnostics showing:
  - provider used
  - whether chunking was required
  - completed and failed chunks
  - transcript/output paths
  - progress/receipt paths
  - notes about any transformation or recovery steps that were applied
