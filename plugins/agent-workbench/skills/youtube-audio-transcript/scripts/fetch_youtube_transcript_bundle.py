#!/usr/bin/env python3

import html
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlparse
from urllib.request import Request, urlopen


ROOT = Path(__file__).resolve().parents[5]
HELPER_SCRIPT = ROOT / "scripts" / "fetch-youtube-transcript.py"
AUDIO_TRANSCRIPTION_SCRIPT = (
    ROOT / "plugins" / "agent-workbench" / "skills" / "audio-transcription" / "scripts" / "run_audio_transcription.py"
)
WHISPER_BIN = ROOT / "scripts" / "whisper.cpp" / "build" / "bin" / "whisper-cli"
WHISPER_MODEL = ROOT / "scripts" / "whisper.cpp" / "models" / "ggml-small.en.bin"
DEFAULT_NODE = Path.home() / ".nvm" / "versions" / "node" / "v20.20.0" / "bin" / "node"
DEFAULT_YT_DLP = Path.home() / ".local" / "bin" / "yt-dlp"
USER_AGENT = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/136.0 Safari/537.36"
)


def extract_video_id(value: str) -> str:
    parsed = urlparse(value)
    if parsed.netloc.endswith("youtu.be"):
        return parsed.path.strip("/")
    query = parse_qs(parsed.query)
    return (query.get("v") or [""])[0]


def fetch_text(url: str, timeout: int = 30) -> str:
    request = Request(
        url,
        headers={
            "User-Agent": USER_AGENT,
            "Accept-Language": "en-US,en;q=0.9",
        },
    )
    with urlopen(request, timeout=timeout) as response:
        return response.read().decode("utf-8", errors="replace")


def extract_first_match(text: str, pattern: str) -> str:
    match = re.search(pattern, text or "", flags=re.I | re.S)
    return match.group(1).strip() if match else ""


def extract_meta_property(html_text: str, prop: str) -> str:
    pattern = rf'<meta[^>]+property=["\']{re.escape(prop)}["\'][^>]+content=["\']([^"\']+)["\']'
    return extract_first_match(html_text, pattern)


def extract_meta_itemprop(html_text: str, itemprop: str) -> str:
    pattern = rf'<meta[^>]+itemprop=["\']{re.escape(itemprop)}["\'][^>]+content=["\']([^"\']+)["\']'
    return extract_first_match(html_text, pattern)


def extract_html_title(html_text: str) -> str:
    title = extract_first_match(html_text, r"<title[^>]*>([^<]+)</title>")
    return re.sub(r"\s+-\s+YouTube$", "", title, flags=re.I)


def parse_caption_tracks(html_text: str) -> list[dict]:
    match = re.search(r'"captionTracks":(\[[\s\S]*?\])', html_text or "", flags=re.I)
    if not match:
        return []
    try:
        return json.loads(match.group(1))
    except json.JSONDecodeError:
        return []


def parse_xml_transcript(text: str) -> str:
    segments = [
        html.unescape(segment).replace("\n", " ").strip()
        for segment in re.findall(r"<text\b[^>]*>([\s\S]*?)</text>", text or "", flags=re.I)
    ]
    return " ".join(segment for segment in segments if segment).strip()


def parse_vtt_transcript(text: str) -> str:
    lines = []
    for raw_line in (text or "").splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if line.startswith("WEBVTT") or "-->" in line:
            continue
        if re.match(r"^\d+$", line):
            continue
        lines.append(line)
    return " ".join(lines).strip()


def parse_json3_transcript(text: str) -> str:
    try:
        payload = json.loads(text or "{}")
    except json.JSONDecodeError:
        return ""
    segments: list[str] = []
    for event in payload.get("events") or []:
        segs = event.get("segs") or []
        pieces = [str(seg.get("utf8") or "") for seg in segs]
        joined = html.unescape("".join(pieces)).replace("\n", " ").strip()
        if joined:
            segments.append(joined)
    return " ".join(segments).strip()


def fetch_caption_transcript(caption_tracks: list[dict]) -> tuple[str, str]:
    if not caption_tracks:
        return "", ""
    preferred = next(
        (track for track in caption_tracks if str(track.get("languageCode", "")).lower().startswith("en")),
        caption_tracks[0],
    )
    base_url = str(preferred.get("baseUrl") or "").replace("\\u0026", "&").strip()
    if not base_url:
        return "", ""
    for suffix in ("", "&fmt=json3", "&fmt=vtt", "&fmt=srv3"):
        try:
            payload = fetch_text(base_url + suffix, timeout=20)
        except (HTTPError, URLError, TimeoutError):
            continue
        if not payload.strip():
            continue
        for parser, source in (
            (parse_json3_transcript, "caption-track-json3"),
            (parse_xml_transcript, "caption-track-xml"),
            (parse_vtt_transcript, "caption-track-vtt"),
        ):
            transcript = parser(payload)
            if transcript:
                return transcript, source
    return "", ""


def run_json_command(command: list[str], env: dict[str, str] | None = None) -> dict:
    result = subprocess.run(command, capture_output=True, text=True, env=env, check=True)
    return json.loads(result.stdout or "{}")


def run_text_command(command: list[str], env: dict[str, str] | None = None) -> None:
    subprocess.run(command, capture_output=True, text=True, env=env, check=True)


def run_command(command: list[str], env: dict[str, str] | None = None) -> subprocess.CompletedProcess:
    return subprocess.run(command, capture_output=True, text=True, env=env, check=True)


def resolve_yt_dlp() -> str:
    if DEFAULT_YT_DLP.exists():
        return str(DEFAULT_YT_DLP)
    return shutil.which("yt-dlp") or "yt-dlp"


def resolve_node() -> str:
    if DEFAULT_NODE.exists():
        return str(DEFAULT_NODE)
    return shutil.which("node") or "node"


def probe_version(command: list[str]) -> str:
    try:
        result = subprocess.run(command, capture_output=True, text=True, check=True)
        return (result.stdout or result.stderr or "").strip().splitlines()[0]
    except Exception:
        return ""


def export_subtitles_via_ytdlp(url: str, temp_dir: Path) -> tuple[str, str]:
    ytdlp = resolve_yt_dlp()
    node = resolve_node()
    output_template = str(temp_dir / "source.%(ext)s")
    command = [
        ytdlp,
        "--remote-components", "ejs:github",
        "--js-runtimes", node,
        "--cookies-from-browser", "chrome",
        "--extractor-args", "youtube:player_client=web",
        "--skip-download",
        "--write-auto-subs",
        "--sub-langs", "en",
        "--sub-format", "json3",
        "-o", output_template,
        url,
    ]
    try:
        run_text_command(command)
    except subprocess.CalledProcessError:
        return "", ""

    for candidate in sorted(temp_dir.glob("*.json3")):
        transcript = parse_json3_transcript(candidate.read_text(encoding="utf-8", errors="replace"))
        if transcript:
            return transcript, "yt-dlp-auto-subs"
    for candidate in sorted(temp_dir.glob("*.vtt")):
        transcript = parse_vtt_transcript(candidate.read_text(encoding="utf-8", errors="replace"))
        if transcript:
            return transcript, "yt-dlp-auto-subs"
    return "", ""


def download_media_via_ytdlp(url: str, temp_dir: Path) -> str:
    ytdlp = resolve_yt_dlp()
    node = resolve_node()
    output_template = str(temp_dir / "source.%(ext)s")
    command = [
        ytdlp,
        "--remote-components", "ejs:github",
        "--js-runtimes", node,
        "--cookies-from-browser", "chrome",
        "--extractor-args", "youtube:player_client=web",
        "-f", "18",
        "--no-playlist",
        "-o", output_template,
        url,
    ]
    run_text_command(command)
    for candidate in sorted(temp_dir.iterdir()):
        if candidate.is_file() and candidate.suffix.lower() in {".mp4", ".m4a", ".mp3", ".webm", ".wav", ".aac", ".opus"}:
            return str(candidate)
    return ""


def convert_to_wav(source_path: str, temp_dir: Path) -> str:
    wav_path = temp_dir / "source-whisper.wav"
    run_text_command([
        "ffmpeg",
        "-y",
        "-i", source_path,
        "-ar", "16000",
        "-ac", "1",
        str(wav_path),
    ])
    return str(wav_path)


def transcribe_via_whisper(wav_path: str, temp_dir: Path) -> tuple[str, str]:
    if not AUDIO_TRANSCRIPTION_SCRIPT.exists():
        return "", ""
    transcript_path = temp_dir / "audio-transcription-transcript.txt"
    receipt_path = temp_dir / "audio-transcription-receipt.json"
    run_root = temp_dir / "audio-transcription-run"
    result = run_command(
        [
            "python3",
            str(AUDIO_TRANSCRIPTION_SCRIPT),
            wav_path,
            "--provider", "whisper.cpp",
            "--mode", "background",
            "--no-detach",
            "--run-root", str(run_root),
            "--final-transcript", str(transcript_path),
            "--receipt-path", str(receipt_path),
        ]
    )
    payload = json.loads(result.stdout or "{}")
    transcript_path_str = str(payload.get("transcriptPath") or transcript_path)
    transcript_candidate = Path(transcript_path_str)
    if not transcript_candidate.exists():
        return "", ""
    transcript = transcript_candidate.read_text(encoding="utf-8", errors="replace")
    transcript = re.sub(r"\s+", " ", transcript).strip()
    return transcript, "whisper.cpp"


def probe_media_duration_seconds(media_path: str) -> float | None:
    try:
        result = subprocess.run(
            [
                "ffprobe",
                "-v", "error",
                "-show_entries", "format=duration",
                "-of", "default=noprint_wrappers=1:nokey=1",
                media_path,
            ],
            capture_output=True,
            text=True,
            check=True,
        )
        return float((result.stdout or "").strip())
    except Exception:
        return None


def format_exception(exc: Exception) -> str:
    return f"{exc.__class__.__name__}: {exc}"


def append_step(
    diagnostics: dict,
    *,
    name: str,
    status: str,
    detail: str = "",
    duration_ms: int | None = None,
    transcript_source: str = "",
    transcript_chars: int | None = None,
) -> None:
    entry = {
        "name": name,
        "status": status,
    }
    if detail:
        entry["detail"] = detail
    if duration_ms is not None:
        entry["durationMs"] = duration_ms
    if transcript_source:
        entry["transcriptSource"] = transcript_source
    if transcript_chars is not None:
        entry["transcriptChars"] = transcript_chars
    diagnostics["attemptedSteps"].append(entry)


def main() -> int:
    url = sys.argv[1] if len(sys.argv) > 1 else ""
    if not url:
        print(json.dumps({"transcript": "", "error": "missing-url"}))
        return 0

    diagnostics: dict[str, object] = {
        "attemptedSteps": [],
        "environment": {
            "helperScriptPath": str(HELPER_SCRIPT),
            "helperScriptExists": HELPER_SCRIPT.exists(),
            "audioTranscriptionScriptPath": str(AUDIO_TRANSCRIPTION_SCRIPT),
            "audioTranscriptionScriptExists": AUDIO_TRANSCRIPTION_SCRIPT.exists(),
            "ytDlpPath": resolve_yt_dlp(),
            "ytDlpVersion": probe_version([resolve_yt_dlp(), "--version"]),
            "nodePath": resolve_node(),
            "nodeVersion": probe_version([resolve_node(), "--version"]),
            "whisperBinPath": str(WHISPER_BIN),
            "whisperBinExists": WHISPER_BIN.exists(),
            "whisperModelPath": str(WHISPER_MODEL),
            "whisperModelExists": WHISPER_MODEL.exists(),
            "ffmpegPath": shutil.which("ffmpeg") or "",
            "ffprobePath": shutil.which("ffprobe") or "",
        },
    }

    html_text = ""
    started = time.time()
    try:
        html_text = fetch_text(url)
        append_step(
            diagnostics,
            name="fetch-watch-page-html",
            status="success",
            detail=f"htmlChars={len(html_text)}",
            duration_ms=int((time.time() - started) * 1000),
        )
    except Exception as exc:  # pragma: no cover - surfaced in output
        append_step(
            diagnostics,
            name="fetch-watch-page-html",
            status="failed",
            detail=format_exception(exc),
            duration_ms=int((time.time() - started) * 1000),
        )
        print(json.dumps({"transcript": "", "error": f"fetch-html-failed: {exc}", "diagnostics": diagnostics}))
        return 0

    metadata = {
        "url": url,
        "videoId": extract_video_id(url),
        "title": extract_meta_property(html_text, "og:title") or extract_html_title(html_text),
        "description": extract_meta_property(html_text, "og:description") or extract_first_match(
            html_text, r'<meta[^>]+name=["\']description["\'][^>]+content=["\']([^"\']+)["\']'
        ),
        "channel": extract_meta_itemprop(html_text, "author") or extract_meta_property(html_text, "og:site_name"),
        "publishedAt": extract_meta_itemprop(html_text, "datePublished")
        or extract_meta_property(html_text, "video:release_date"),
    }

    transcript = ""
    transcript_source = ""
    notes: list[str] = []

    if HELPER_SCRIPT.exists():
        step_started = time.time()
        try:
            payload = run_json_command(["python3", str(HELPER_SCRIPT), url])
            transcript = str(payload.get("transcript") or "").strip()
            if transcript:
                transcript_source = "youtube-transcript-api-helper"
                append_step(
                    diagnostics,
                    name="helper-transcript-api",
                    status="success",
                    detail="helper returned transcript",
                    duration_ms=int((time.time() - step_started) * 1000),
                    transcript_source=transcript_source,
                    transcript_chars=len(transcript),
                )
            else:
                append_step(
                    diagnostics,
                    name="helper-transcript-api",
                    status="empty",
                    detail="helper returned empty transcript",
                    duration_ms=int((time.time() - step_started) * 1000),
                )
        except Exception as exc:
            notes.append(f"helper-script-failed: {exc}")
            append_step(
                diagnostics,
                name="helper-transcript-api",
                status="failed",
                detail=format_exception(exc),
                duration_ms=int((time.time() - step_started) * 1000),
            )

    if not transcript:
        step_started = time.time()
        caption_tracks = parse_caption_tracks(html_text)
        diagnostics["captionTrackCount"] = len(caption_tracks)
        transcript, transcript_source = fetch_caption_transcript(caption_tracks)
        if not transcript:
            notes.append("caption-track-fetch-empty")
            append_step(
                diagnostics,
                name="direct-caption-track-fetch",
                status="empty",
                detail=f"captionTracks={len(caption_tracks)}",
                duration_ms=int((time.time() - step_started) * 1000),
            )
        else:
            append_step(
                diagnostics,
                name="direct-caption-track-fetch",
                status="success",
                detail=f"captionTracks={len(caption_tracks)}",
                duration_ms=int((time.time() - step_started) * 1000),
                transcript_source=transcript_source,
                transcript_chars=len(transcript),
            )

    with tempfile.TemporaryDirectory(prefix="obsidian-youtube-skill-") as temp_dir_raw:
        temp_dir = Path(temp_dir_raw)

        if not transcript:
            step_started = time.time()
            subs_transcript, subs_source = export_subtitles_via_ytdlp(url, temp_dir)
            if subs_transcript:
                transcript, transcript_source = subs_transcript, subs_source
                append_step(
                    diagnostics,
                    name="yt-dlp-subtitle-export",
                    status="success",
                    detail="yt-dlp exported subtitles",
                    duration_ms=int((time.time() - step_started) * 1000),
                    transcript_source=transcript_source,
                    transcript_chars=len(transcript),
                )
            else:
                notes.append("yt-dlp-auto-subs-empty")
                append_step(
                    diagnostics,
                    name="yt-dlp-subtitle-export",
                    status="empty",
                    detail="no downloadable subtitle text landed",
                    duration_ms=int((time.time() - step_started) * 1000),
                )

        if not transcript:
            step_started = time.time()
            try:
                media_path = download_media_via_ytdlp(url, temp_dir)
                media_duration = probe_media_duration_seconds(media_path) if media_path else None
                if media_path:
                    append_step(
                        diagnostics,
                        name="yt-dlp-media-download",
                        status="success",
                        detail=f"mediaPath={media_path}",
                        duration_ms=int((time.time() - step_started) * 1000),
                    )
                    if media_duration is not None:
                        diagnostics["downloadedMediaDurationSec"] = media_duration
            except subprocess.CalledProcessError as exc:
                media_path = ""
                notes.append(f"yt-dlp-media-download-failed: {exc}")
                append_step(
                    diagnostics,
                    name="yt-dlp-media-download",
                    status="failed",
                    detail=format_exception(exc),
                    duration_ms=int((time.time() - step_started) * 1000),
                )
            if media_path:
                try:
                    ffmpeg_started = time.time()
                    wav_path = convert_to_wav(media_path, temp_dir)
                    append_step(
                        diagnostics,
                        name="ffmpeg-convert-to-16k-mono-wav",
                        status="success",
                        detail=f"wavPath={wav_path}",
                        duration_ms=int((time.time() - ffmpeg_started) * 1000),
                    )
                    whisper_started = time.time()
                    transcript, transcript_source = transcribe_via_whisper(wav_path, temp_dir)
                    if not transcript:
                        notes.append("whisper-output-empty")
                        append_step(
                            diagnostics,
                            name="whisper-transcription",
                            status="empty",
                            detail="whisper completed but transcript file was empty",
                            duration_ms=int((time.time() - whisper_started) * 1000),
                        )
                    else:
                        append_step(
                            diagnostics,
                            name="whisper-transcription",
                            status="success",
                            detail="whisper produced transcript",
                            duration_ms=int((time.time() - whisper_started) * 1000),
                            transcript_source=transcript_source,
                            transcript_chars=len(transcript),
                        )
                except subprocess.CalledProcessError as exc:
                    notes.append(f"ffmpeg-or-whisper-failed: {exc}")
                    append_step(
                        diagnostics,
                        name="ffmpeg-or-whisper",
                        status="failed",
                        detail=format_exception(exc),
                    )

    diagnostics["notes"] = notes
    diagnostics["finalTranscriptSource"] = transcript_source
    diagnostics["finalTranscriptChars"] = len(transcript)
    diagnostics["success"] = bool(transcript)
    print(json.dumps({
        **metadata,
        "transcript": transcript,
        "transcriptSource": transcript_source,
        "notes": notes,
        "diagnostics": diagnostics,
    }))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
