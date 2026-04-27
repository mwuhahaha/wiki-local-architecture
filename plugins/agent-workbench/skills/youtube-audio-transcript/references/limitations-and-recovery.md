# YouTube Transcript Recovery: Limits And Workarounds

This file records concrete YouTube transcript recovery limitations and the recovery steps that moved prior jobs forward.

## 1. Transcript API can fail even when the video is public

Observed failure:

- `youtube_transcript_api._errors.IpBlocked`

Implication:

- a public YouTube page does not guarantee transcript API access from the current IP
- do not treat an empty helper result as evidence that the video has no transcript

Response:

1. keep the helper/API path first because it is cheap when it works
2. immediately fall through to watch-page parsing and stronger recovery paths when it fails

## 2. Watch page may expose `captionTracks`, but timedtext can still be empty

Observed pattern:

- watch-page HTML contained `captionTracks`
- direct `api/timedtext` requests returned `200`
- response body was empty across default, `fmt=json3`, `fmt=vtt`, and `fmt=srv3`

Implication:

- presence of `captionTracks` is only a signal, not a usable transcript

Response:

1. parse `captionTracks`
2. try multiple timedtext formats
3. verify body content is non-empty
4. if all are empty, escalate to yt-dlp subtitle export or full media download

## 3. Outdated `yt-dlp` can look like a network problem

Observed local version:

- system `yt-dlp`: `2022.04.08`

Observed failures:

- `Unable to extract Initial JS player n function name`
- uploader-id extraction failures
- player challenge / API errors

Implication:

- do not keep retrying the same old binary

Response:

1. prefer `~/.local/bin/yt-dlp` once updated
2. verify the active version explicitly with:

```bash
~/.local/bin/yt-dlp --version
```

## 4. Browser cookies matter

Observed improvement:

- `--cookies-from-browser chrome` successfully extracted cookies and allowed deeper access paths

Implication:

- use browser cookies by default for the stronger YouTube recovery path in this repo

Response:

```bash
~/.local/bin/yt-dlp --cookies-from-browser chrome ...
```

## 5. Modern YouTube extraction may require JS challenge solving

Observed warning and recovery:

- yt-dlp warned that a JS runtime was needed
- enabling `node` and `--remote-components ejs:github` allowed format listing and later media download

Required shape:

```bash
~/.local/bin/yt-dlp \
  --remote-components ejs:github \
  --js-runtimes node \
  --cookies-from-browser chrome \
  --extractor-args "youtube:player_client=web" \
  ...
```

## 6. Subtitle export can still fail because of PO-token requirements

Observed warning:

- some subtitles were not downloadable without a subtitles PO token
- automatic captions could remain unavailable even after yt-dlp otherwise reached the video successfully

Implication:

- successful page extraction does not guarantee subtitle export

Response:

- if subtitle export is blocked by missing PO tokens, switch to media download + whisper

## 7. Media download plus local whisper is the durable fallback

Observed working path:

- updated `yt-dlp` could list formats
- format `18` was available
- media download succeeded
- `ffmpeg` conversion to 16 kHz mono WAV succeeded

Response:

```bash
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
```

Then hand the resulting local audio to `audio-transcription`, which currently uses `whisper.cpp` and owns normalization, chunking, resumability, and progress reporting.

## 8. Full-media whisper can be very expensive in wall-clock time

Observed local case:

- a file that first looked like a short livestream turned out to be about `7h 54m`
- a 5-minute sample was mostly blank audio
- blank openings can make runtime estimates optimistic

Implication:

- always measure duration before promising a full run
- for very long recordings, tell the caller the expected wall-clock cost before starting

Recommended checks:

```bash
ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 /tmp/source.mp4
```

## 9. What counts as success

Success is not:

- finding the page title
- seeing `captionTracks`
- getting `HTTP 200` from a transcript endpoint

Success is:

- a non-empty transcript with known provenance
- or an explicit failure note that names the blocking layer:
  - transcript API blocked
  - timedtext empty
  - subtitle export blocked by PO token
  - media download blocked
  - whisper unavailable
