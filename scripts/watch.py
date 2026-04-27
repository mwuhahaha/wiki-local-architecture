#!/usr/bin/env python3
"""
Watches INCOMING for new audio files from Syncthing.
Transcribes with whisper.cpp, then routes via the librarian:
  - confidence >= 80%  → ingest automatically into the matched project
  - confidence <  80%  → append to raw/queue.md for manual review

Claude remains the primary agent for both routing and ingest. Codex is only
used as a fallback when Claude fails or times out, and only if the most recent
local Codex rate-limit telemetry shows primary-window usage below 50%. If that
budget signal is missing or stale, fallback is disabled and the transcript is
queued to wait for Claude again.

INCOMING defaults to <repo>/incoming (general shared dropzone). Set INCOMING to
the Syncthing-backed capture folder if you keep it elsewhere.
"""

import json
import os
import re
import sys
import time
import subprocess
import urllib.error
import urllib.request
from pathlib import Path
from datetime import datetime
from watchdog.observers import Observer
from watchdog.events import FileSystemEventHandler

# Calendar generator — imported here so watch.py can call it in-process
# after every ingest without spawning a subprocess.
sys.path.insert(0, str(Path(__file__).parent))
from generate_calendar import generate as regenerate_calendar

_in_flight: set[str] = set()  # paths currently being processed; prevents duplicate events
_unreadable_audio: dict[str, tuple[int, int]] = {}

SCRIPT_DIR    = Path(__file__).parent
WIKI_ROOT     = SCRIPT_DIR.parent
INCOMING      = Path(os.environ.get("INCOMING", str(WIKI_ROOT / "incoming")))
SOURCES       = WIKI_ROOT / "raw" / "sources"
QUEUE_FILE    = WIKI_ROOT / "raw" / "queue.md"
PROJECTS_FILE = SCRIPT_DIR / "projects.json"
WHISPER_BIN   = SCRIPT_DIR / "whisper.cpp" / "build" / "bin" / "whisper-cli"
WHISPER_MODEL = SCRIPT_DIR / "whisper.cpp" / "models" / "ggml-small.en.bin"
WHISPER_LIB_DIRS = [
    str(SCRIPT_DIR / "whisper.cpp" / "build" / "src"),
    str(SCRIPT_DIR / "whisper.cpp" / "build" / "ggml" / "src"),
]
LOG_FILE             = SCRIPT_DIR / "watch.log"
DETAIL_LOG_DIR       = SCRIPT_DIR / "watch-detail"
AUDIO_EXTENSIONS     = {".m4a", ".mp3", ".wav", ".ogg", ".opus", ".flac"}
CALENDAR_RELEVANT_PREFIXES = (
    "wiki/events/",
    "wiki/talks/",
    "wiki/hikes/",
    "wiki/people/",
)
CLAUDE_BIN           = Path(os.environ.get("CLAUDE_BIN", "claude"))
CODEX_NODE_BIN       = Path(os.environ.get("CODEX_NODE_BIN", "/usr/bin/node"))
CODEX_BIN            = Path(os.environ.get("CODEX_BIN", "codex"))
CODEX_JS             = Path(os.environ.get("CODEX_JS", "/usr/local/lib/node_modules/@openai/codex/bin/codex.js"))
CODEX_SESSIONS_DIR   = Path(os.environ.get("CODEX_SESSIONS_DIR", str(Path.home() / ".codex" / "sessions")))
CONFIDENCE_THRESHOLD = 0.80
NEW_PROJECT_THRESHOLD = 0.90  # auto-create project above this; queue for review below
CLAUDE_LIBRARIAN_TIMEOUT_SEC = 120
CLAUDE_INGEST_TIMEOUT_SEC = 480
CODEX_PRIMARY_USAGE_CEILING_PERCENT = 50.0
CODEX_RATE_LIMIT_MAX_AGE_SEC = 6 * 60 * 60
AUTO_RETRY_INTERVAL_SEC = 5 * 60
DETAIL_LOG_RETENTION_DAYS = 7
STALE_PENDING_RECOVERY_AGE_SEC = 60
WIKI_BROWSER_API = os.environ.get("WIKI_BROWSER_API", "http://127.0.0.1:3080")

IGNORED_INCOMING_PREFIXES = (
    ".",
    ".evr_recently_deleted_",
    ".syncthing.",
)

# Subdirectories scaffolded per genre when auto-creating a new project.
# Add entries here when new genres are defined in projects.json.
GENRE_SUBDIRS: dict[str, list[str]] = {
    "event": [
        "wiki/events", "wiki/people", "wiki/companies", "wiki/topics",
        "wiki/tools", "wiki/talks", "wiki/conversations", "wiki/personal-notes",
        "raw/sources",
    ],
    "personal-journal": [
        "wiki/entries", "wiki/chapters", "wiki/people", "wiki/places",
        "wiki/topics", "wiki/tasks", "wiki/ideas", "wiki/foods", "wiki/animals", "wiki/events",
        "wiki/music", "wiki/hikes", "wiki/apartments",
        "raw/sources",
    ],
}
GENRE_SUBDIRS_DEFAULT = [
    "wiki/people", "wiki/topics", "wiki/notes",
    "raw/sources",
]


# ---------------------------------------------------------------------------
# Logging
# ---------------------------------------------------------------------------

def log(msg: str):
    """Print to stdout and append to watch.log with timestamp."""
    ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    line = f"[{ts}] {msg}"
    print(line)
    with open(LOG_FILE, "a") as f:
        f.write(line + "\n")


def rotate_detail_logs():
    """Delete verbose detail logs older than the retention window."""
    DETAIL_LOG_DIR.mkdir(parents=True, exist_ok=True)
    cutoff = time.time() - (DETAIL_LOG_RETENTION_DAYS * 24 * 60 * 60)
    for path in DETAIL_LOG_DIR.glob("watch-detail-*.log"):
        try:
            if path.stat().st_mtime < cutoff:
                path.unlink()
        except OSError:
            continue


def detail_log_path() -> Path:
    DETAIL_LOG_DIR.mkdir(parents=True, exist_ok=True)
    return DETAIL_LOG_DIR / f"watch-detail-{datetime.now().strftime('%Y-%m-%d')}.log"


def log_detail_block(header: str, content: str) -> Path:
    """Write verbose agent output to the daily detail log."""
    rotate_detail_logs()
    path = detail_log_path()
    ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    with open(path, "a") as f:
        f.write(f"\n{'='*60}\n[{ts}] {header}\n{'='*60}\n")
        f.write(content.rstrip())
        f.write("\n")
    return path


def _update_transcript_frontmatter_local(transcript_path: Path, updates: dict[str, str]):
    """Update simple YAML frontmatter keys on a transcript markdown file."""
    try:
        content = transcript_path.read_text()
    except OSError:
        return

    if not content.startswith("---\n"):
        return

    closing = content.find("\n---\n", 4)
    if closing == -1:
        return

    frontmatter = content[4:closing].splitlines()
    body = content[closing + 5:]
    seen_keys: set[str] = set()
    new_frontmatter: list[str] = []

    for line in frontmatter:
        if ":" not in line:
            new_frontmatter.append(line)
            continue
        key, _, _value = line.partition(":")
        normalized_key = key.strip()
        if normalized_key in updates:
            new_frontmatter.append(f"{normalized_key}: {updates[normalized_key]}")
            seen_keys.add(normalized_key)
        else:
            new_frontmatter.append(line)

    for key, value in updates.items():
        if key not in seen_keys:
            new_frontmatter.append(f"{key}: {value}")

    transcript_path.write_text("---\n" + "\n".join(new_frontmatter) + "\n---\n" + body)


def browser_api_unavailable(exc: Exception) -> bool:
    return not hasattr(exc, "status_code") and "Wiki browser API unavailable" in str(exc)


def should_fallback_transcript_status_write(exc: Exception) -> bool:
    if browser_api_unavailable(exc):
        return True
    status_code = getattr(exc, "status_code", None)
    return isinstance(status_code, int) and status_code >= 500


def update_transcript_frontmatter(transcript_path: Path, updates: dict[str, str]):
    payload: dict[str, object] = {
        "transcriptPath": str(transcript_path),
    }
    if "status" in updates:
        payload["status"] = updates["status"]
    if "routed_project" in updates:
        payload["routedProject"] = updates["routed_project"]
    if "auto_retry" in updates:
        payload["autoRetry"] = str(updates["auto_retry"]).strip().lower() == "true"
    if "queue_stage" in updates:
        payload["queueStage"] = updates["queue_stage"]
    if "retry_count" in updates:
        payload["retryCount"] = updates["retry_count"]
    if "last_retry_at" in updates:
        payload["lastRetryAt"] = updates["last_retry_at"]

    try:
        api_post_json("/api/watcher/transcript-status", payload, timeout_sec=120)
    except Exception as exc:
        if should_fallback_transcript_status_write(exc):
            log(
                f"Watcher transcript status API unavailable for {transcript_path.name}; "
                "falling back to local frontmatter write"
            )
            _update_transcript_frontmatter_local(transcript_path, updates)
            return
        payload = getattr(exc, "payload", {}) or {}
        status_code = getattr(exc, "status_code", None)
        if status_code == 409 or payload.get("outcome") == "rejected-stale":
            log(
                f"Watcher transcript status update skipped for {transcript_path.name} "
                "because the source file changed on disk."
            )
            return
        log(
            f"Watcher transcript status API write failed for {transcript_path.name}; "
            f"leaving local frontmatter unchanged: {exc}"
        )


def mark_transcript_status(
    transcript_path: Path,
    status: str,
    *,
    routed_project: str | None = None,
    auto_retry: bool | None = None,
    queue_stage: str | None = None,
    retry_count: int | None = None,
    last_retry_at: str | None = None,
):
    updates = {"status": status}
    if routed_project:
        updates["routed_project"] = routed_project
    if auto_retry is not None:
        updates["auto_retry"] = "true" if auto_retry else "false"
    if queue_stage:
        updates["queue_stage"] = queue_stage
    if retry_count is not None:
        updates["retry_count"] = str(retry_count)
    if last_retry_at:
        updates["last_retry_at"] = last_retry_at
    update_transcript_frontmatter(transcript_path, updates)


def read_transcript_frontmatter(transcript_path: Path) -> dict[str, str]:
    try:
        content = transcript_path.read_text()
    except OSError:
        return {}

    if not content.startswith("---\n"):
        return {}

    closing = content.find("\n---\n", 4)
    if closing == -1:
        return {}

    data: dict[str, str] = {}
    for line in content[4:closing].splitlines():
        if ":" not in line:
            continue
        key, value = line.split(":", 1)
        data[key.strip()] = value.strip()
    return data


def queue_already_contains(transcript_path: Path) -> bool:
    if not QUEUE_FILE.exists():
        return False
    needle = f"`{transcript_path}`"
    try:
        return needle in QUEUE_FILE.read_text()
    except OSError:
        return False


def api_post_json(api_path: str, payload: dict, timeout_sec: int = 120) -> dict:
    url = f"{WIKI_BROWSER_API.rstrip('/')}{api_path}"
    request = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout_sec) as response:
            body = response.read().decode("utf-8")
            return json.loads(body) if body else {}
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="ignore")
        message = body
        try:
            parsed = json.loads(body) if body else {}
            message = parsed.get("error") or parsed.get("message") or body or str(exc)
            error = RuntimeError(message)
            error.status_code = exc.code
            error.payload = parsed
            raise error
        except json.JSONDecodeError:
            error = RuntimeError(message or str(exc))
            error.status_code = exc.code
            error.payload = {}
            raise error
    except urllib.error.URLError as exc:
        raise RuntimeError(f"Wiki browser API unavailable: {exc.reason}") from exc


# ---------------------------------------------------------------------------
# Projects
# ---------------------------------------------------------------------------

def load_projects() -> list[dict]:
    with open(PROJECTS_FILE) as f:
        return json.load(f)


def tail_jsonl_lines(path: Path, max_lines: int = 200) -> list[str]:
    try:
        lines = path.read_text(errors="ignore").splitlines()
    except OSError:
        return []
    return lines[-max_lines:]


def read_latest_codex_rate_limits() -> tuple[dict | None, str]:
    if not CODEX_SESSIONS_DIR.exists():
        return None, "Codex session telemetry directory not found"

    try:
        candidates = sorted(
            (path for path in CODEX_SESSIONS_DIR.rglob("*.jsonl") if path.is_file()),
            key=lambda item: item.stat().st_mtime,
            reverse=True,
        )[:30]
    except OSError:
        return None, "Unable to inspect Codex session telemetry"

    for session_file in candidates:
        for line in reversed(tail_jsonl_lines(session_file)):
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                continue
            if event.get("type") != "event_msg":
                continue
            payload = event.get("payload") or {}
            if payload.get("type") != "token_count":
                continue
            rate_limits = payload.get("rate_limits") or {}
            primary = rate_limits.get("primary") or {}
            used_percent = primary.get("used_percent")
            window_minutes = primary.get("window_minutes")
            resets_at = primary.get("resets_at")
            timestamp = event.get("timestamp")
            if used_percent is None or window_minutes is None:
                continue
            return {
                "used_percent": float(used_percent),
                "window_minutes": int(window_minutes),
                "resets_at": int(resets_at) if resets_at else 0,
                "timestamp": str(timestamp or ""),
                "session_file": str(session_file),
            }, ""
    return None, "No recent Codex rate-limit telemetry found"


def codex_budget_allows_fallback() -> tuple[bool, str]:
    limits, error = read_latest_codex_rate_limits()
    if not limits:
        return False, error

    event_ts = 0.0
    if limits.get("timestamp"):
        try:
            event_ts = datetime.fromisoformat(limits["timestamp"].replace("Z", "+00:00")).timestamp()
        except ValueError:
            event_ts = 0.0
    if event_ts and (time.time() - event_ts) > CODEX_RATE_LIMIT_MAX_AGE_SEC:
        return False, "Codex rate-limit telemetry is stale"

    used_percent = float(limits["used_percent"])
    window_minutes = int(limits["window_minutes"])
    if used_percent >= CODEX_PRIMARY_USAGE_CEILING_PERCENT:
        return False, (
            f"Codex primary window is already at {used_percent:.1f}% "
            f"for the current {window_minutes}-minute window"
        )
    return True, (
        f"Codex primary window is at {used_percent:.1f}% "
        f"for the current {window_minutes}-minute window"
    )


def run_claude_print(prompt: str, cwd: Path, timeout_sec: int) -> tuple[str, int, str]:
    try:
        result = subprocess.run(
            [str(CLAUDE_BIN), "--print", "--dangerously-skip-permissions", prompt],
            capture_output=True, text=True, cwd=str(cwd), timeout=timeout_sec
        )
        output = result.stdout or ""
        if result.stderr:
            output += f"\n[stderr]\n{result.stderr}"
        return output, result.returncode, ""
    except subprocess.TimeoutExpired as exc:
        output = (exc.stdout or "") if isinstance(exc.stdout, str) else ""
        stderr = (exc.stderr or "") if isinstance(exc.stderr, str) else ""
        if stderr:
            output += f"\n[stderr]\n{stderr}"
        return output, 124, f"Claude timed out after {timeout_sec}s"


def run_codex_exec(prompt: str, cwd: Path) -> tuple[str, int, str]:
    try:
        result = subprocess.run(
            [
                str(CODEX_NODE_BIN),
                str(CODEX_JS),
                "exec",
                "--skip-git-repo-check",
                "--dangerously-bypass-approvals-and-sandbox",
                "-C",
                str(cwd),
                prompt,
            ],
            capture_output=True,
            text=True,
        )
        output = result.stdout or ""
        if result.stderr:
            output += f"\n[stderr]\n{result.stderr}"
        return output, result.returncode, ""
    except subprocess.TimeoutExpired:
        return "", 124, "Codex timed out"


def run_agent_with_codex_fallback(
    *,
    prompt: str,
    cwd: Path,
    claude_timeout_sec: int,
    label: str,
) -> tuple[str, int, str]:
    claude_output, claude_returncode, claude_error = run_claude_print(prompt, cwd, claude_timeout_sec)
    if claude_returncode == 0:
        return claude_output, 0, "claude"

    reason = claude_error or f"Claude exited {claude_returncode}"
    log(f"{label}: Claude unavailable, checking Codex fallback ({reason})")

    allowed, budget_reason = codex_budget_allows_fallback()
    if not allowed:
        log(f"{label}: Codex fallback blocked — {budget_reason}")
        return claude_output, claude_returncode, "claude_blocked_no_codex_budget"

    log(f"{label}: Codex fallback allowed — {budget_reason}")
    codex_output, codex_returncode, codex_error = run_codex_exec(prompt, cwd)
    if codex_returncode == 0:
        return codex_output, 0, "codex"

    fallback_reason = codex_error or f"Codex exited {codex_returncode}"
    log(f"{label}: Codex fallback failed ({fallback_reason})")
    sections: list[str] = []
    if claude_output.strip():
        sections.append(f"[Claude primary output]\n{claude_output}")
    else:
        sections.append("[Claude primary output]\n(no stdout/stderr captured)")
    if codex_output.strip():
        sections.append(f"[Codex fallback output]\n{codex_output}")
    else:
        sections.append("[Codex fallback output]\n(no stdout/stderr captured)")
    combined_output = "\n\n".join(sections)
    return combined_output, codex_returncode, "codex_failed"


# ---------------------------------------------------------------------------
# Audio → transcript
# ---------------------------------------------------------------------------

def get_duration(audio_path: Path) -> float | None:
    """Return audio duration in seconds via ffprobe, or None on failure."""
    try:
        result = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "format=duration",
             "-of", "default=noprint_wrappers=1:nokey=1", str(audio_path)],
            capture_output=True, text=True, timeout=10
        )
        if result.returncode == 0:
            return float(result.stdout.strip())
    except (ValueError, subprocess.TimeoutExpired, FileNotFoundError):
        pass
    return None


def to_wav(audio_path: Path) -> Path:
    """Convert any audio format to 16kHz mono WAV for whisper. Returns wav path."""
    if audio_path.suffix.lower() == ".wav":
        return audio_path
    wav_path = Path("/tmp") / (audio_path.stem + "_whisper_tmp.wav")
    subprocess.run(
        ["ffmpeg", "-y", "-i", str(audio_path), "-ar", "16000", "-ac", "1", str(wav_path)],
        capture_output=True, check=True
    )
    return wav_path


def transcribe(audio_path: Path) -> Path | None:
    timestamp = datetime.now().strftime("%Y-%m-%d_%H-%M")
    out_stem  = f"{timestamp}_{audio_path.stem}"
    out_txt   = SOURCES / f"{out_stem}.txt"
    out_md    = SOURCES / f"{out_stem}.md"

    log(f"Transcribing {audio_path.name}...")
    try:
        wav_path = to_wav(audio_path)
    except subprocess.CalledProcessError as e:
        log(f"ffmpeg error on {audio_path.name}: {e.stderr}")
        return None

    duration = get_duration(audio_path)

    whisper_env = os.environ.copy()
    whisper_env["LD_LIBRARY_PATH"] = ":".join(WHISPER_LIB_DIRS) + (
        ":" + whisper_env["LD_LIBRARY_PATH"] if "LD_LIBRARY_PATH" in whisper_env else ""
    )
    result = subprocess.run(
        [str(WHISPER_BIN), "-m", str(WHISPER_MODEL), "-f", str(wav_path),
         "--output-txt", "--output-file", str(SOURCES / out_stem)],
        capture_output=True, text=True, env=whisper_env
    )

    if wav_path != audio_path:
        wav_path.unlink(missing_ok=True)

    if result.returncode != 0:
        log(f"Whisper error on {audio_path.name}: {result.stderr[:200]}")
        return None

    if out_txt.exists():
        content = out_txt.read_text().strip()
        word_count = len(content.split())
        duration_line = f"duration_sec: {duration:.1f}\n" if duration is not None else ""
        md_content = (
            f"---\n"
            f"date: {datetime.now().strftime('%Y-%m-%d')}\n"
            f"time: {datetime.now().strftime('%H:%M')}\n"
            f"source_audio: {audio_path.name}\n"
            f"{duration_line}"
            f"word_count: {word_count}\n"
            f"type: transcript\n"
            f"status: pending\n"
            f"---\n\n"
            f"# Transcript: {audio_path.stem}\n\n"
            f"{content}\n"
        )
        out_md.write_text(md_content)
        out_txt.unlink(missing_ok=True)
        dur_str = f"{duration:.0f}s, " if duration is not None else ""
        log(f"Transcript saved: {out_md.name} ({dur_str}{word_count} words)")
        return out_md

    return None


# ---------------------------------------------------------------------------
# Librarian — routes transcript to the right project
# ---------------------------------------------------------------------------

def librarian_route(transcript_path: Path) -> tuple[str, float, str, dict, bool]:
    """Ask Claude to classify the transcript.
    Returns (project_name, confidence, reason, extra).
    project_name == "new" means no existing project fits; extra contains
    suggested_name, suggested_description, and suggested_genre in that case.
    """
    projects = load_projects()
    project_list = "\n".join(
        f"- {p['name']} [{p.get('genre', 'unknown')}]: {p['description']}"
        for p in projects
    )
    known_genres = ", ".join(sorted(GENRE_SUBDIRS.keys()))
    preview = transcript_path.read_text()[:2000]

    prompt = (
        "You are a recording librarian. Classify this transcript into the most appropriate "
        "existing project, or flag it as needing a new project.\n\n"
        f"Existing projects (name [genre]: description):\n{project_list}\n\n"
        f"Known genres: {known_genres}\n\n"
        f"Transcript:\n{preview}\n\n"
        "If the recording fits an existing project, respond with JSON only:\n"
        '{"project": "<name>", "confidence": <0.0-1.0>, "reason": "<one sentence>"}\n\n'
        "If the recording clearly does NOT fit any existing project, respond with JSON only:\n"
        '{"project": "new", "confidence": <0.0-1.0>, "reason": "<one sentence>", '
        '"suggested_name": "<kebab-case-slug>", '
        '"suggested_description": "<one sentence: what recordings belong here>", '
        f'"suggested_genre": "<one of: {known_genres}>"'
        '}'
    )

    output, returncode, agent_used = run_agent_with_codex_fallback(
        prompt=prompt,
        cwd=WIKI_ROOT,
        claude_timeout_sec=CLAUDE_LIBRARIAN_TIMEOUT_SEC,
        label=f"librarian {transcript_path.name}",
    )

    match = re.search(r'\{[^{}]+\}', output, re.DOTALL)
    if match:
        try:
            data = json.loads(match.group())
            extra = {k: data[k] for k in
                     ("suggested_name", "suggested_description", "suggested_genre")
                     if k in data}
            return data["project"], float(data["confidence"]), data["reason"], extra, False
        except (json.JSONDecodeError, KeyError):
            pass

    detail_path = log_detail_block(
        f"LIBRARIAN OUTPUT ({agent_used}): {transcript_path.name}",
        output or "(no stdout/stderr captured)",
    )
    log(
        f"Librarian parse error for {transcript_path.name} via {agent_used} "
        f"— detailed output saved to {detail_path.name}"
    )
    auto_retry = returncode != 0 or agent_used in {"claude_blocked_no_codex_budget", "codex_failed"}
    reason = (
        "librarian unavailable — retry automatically when agent capacity returns"
        if auto_retry
        else "librarian parse error — manual review required"
    )
    return projects[0]["name"], 0.0, reason, {}, auto_retry


def add_to_queue(transcript_path: Path, project: str, confidence: float, reason: str,
                 extra: dict | None = None,
                 *,
                 auto_retry: bool = False,
                 queue_stage: str = "librarian"):
    pct = int(confidence * 100)
    if project == "new" and extra:
        sug_name = extra.get("suggested_name", "unknown")
        sug_desc = extra.get("suggested_description", "")
        sug_genre = extra.get("suggested_genre", "unknown")
        log(f"Queued new-project ({pct}%): {transcript_path.name} → suggested: {sug_name} [{sug_genre}]")
    else:
        log(f"Queued ({pct}%): {transcript_path.name} → best guess: {project}")
    try:
        queue_result = api_post_json(
            "/api/watcher/queue",
            {
                "action": "append",
                "transcriptPath": str(transcript_path),
                "project": project,
                "confidence": confidence,
                "reason": reason,
                "extra": extra or {},
            },
            timeout_sec=120,
        )
        if queue_result.get("duplicateSkipped"):
            log(f"Queue already contains {transcript_path.name} — not appending duplicate entry")
    except Exception as exc:
        log(f"Watcher queue API append failed for {transcript_path.name}; falling back to local queue write: {exc}")
        if not QUEUE_FILE.exists():
            QUEUE_FILE.parent.mkdir(parents=True, exist_ok=True)
            QUEUE_FILE.write_text(
                "# Recording Queue\n\n"
                "Recordings the librarian couldn't route with ≥80% confidence. "
                "Work through these at the start of a Claude session.\n\n---\n\n"
            )
        if project == "new" and extra:
            sug_name = extra.get("suggested_name", "unknown")
            sug_desc = extra.get("suggested_description", "")
            sug_genre = extra.get("suggested_genre", "unknown")
            entry = (f"- [ ] `{transcript_path}` | 🆕 new project suggested: **{sug_name}** "
                     f"[{sug_genre}] ({pct}%) | \"{reason}\" | desc: \"{sug_desc}\"\n")
        else:
            entry = f"- [ ] `{transcript_path}` | best guess: **{project}** ({pct}%) | \"{reason}\"\n"
        if queue_already_contains(transcript_path):
            log(f"Queue already contains {transcript_path.name} — not appending duplicate entry")
        else:
            with open(QUEUE_FILE, "a") as f:
                f.write(entry)
    routed_project = None if project == "new" else project
    mark_transcript_status(
        transcript_path,
        "queued",
        routed_project=routed_project,
        auto_retry=auto_retry,
        queue_stage=queue_stage,
    )


def resolve_queue_entry(transcript_path: Path, note: str):
    try:
        api_post_json(
            "/api/watcher/queue",
            {
                "action": "resolve",
                "transcriptPath": str(transcript_path),
                "note": note,
            },
            timeout_sec=120,
        )
    except Exception as exc:
        log(f"Watcher queue API resolve failed for {transcript_path.name}; falling back to local queue write: {exc}")
        if not QUEUE_FILE.exists():
            return
        needle = f"`{transcript_path}`"
        try:
            lines = QUEUE_FILE.read_text().splitlines()
        except OSError:
            return

        changed = False
        updated_lines: list[str] = []
        for line in lines:
            if needle in line and line.startswith("- [ ]"):
                next_line = line.replace("- [ ]", "- [x]", 1)
                if note and note not in next_line:
                    next_line += f" | {note}"
                updated_lines.append(next_line)
                changed = True
            else:
                updated_lines.append(line)

        if changed:
            QUEUE_FILE.write_text("\n".join(updated_lines).rstrip() + "\n")


def maybe_complete_todo_task_from_transcript(transcript_path: Path, project: dict) -> bool:
    if str(project.get("genre", "")).strip() != "to-do-list":
        return False

    try:
        result = api_post_json(
            f"/api/projects/{project['name']}/todo-complete-from-transcript",
            {
                "transcriptPath": str(transcript_path),
            },
            timeout_sec=120,
        )
    except Exception as exc:
        log(f"To-do task completion check failed for {transcript_path.name}: {exc}")
        return False

    if not (result.get("handled") or result.get("skipped")):
        return False

    matched = result.get("matchedTask") or {}
    task_text = str(matched.get("taskText", "")).strip() or "(unknown task)"
    page_title = str(matched.get("pageTitle", "")).strip() or project["name"]
    confidence = float(result.get("confidence") or 0.0)
    log(
        f"Completed to-do task from transcript: {transcript_path.name} → "
        f"{task_text} [{page_title}] ({int(confidence * 100)}%)"
    )
    mark_transcript_status(transcript_path, "ingested", routed_project=project["name"])
    resolve_queue_entry(transcript_path, f"auto-completed task → **{task_text}**")
    return True


def create_project(name: str, description: str, genre: str = "general") -> dict:
    """Create a new project through the browser server so projects.json stays coordinated."""
    project_path = WIKI_ROOT / name
    response = api_post_json(
        "/api/projects",
        {
            "name": name,
            "path": str(project_path),
            "description": description,
            "genre": genre,
        },
        timeout_sec=120,
    )
    project = response.get("project") or {}
    if not project:
        raise RuntimeError("Browser server did not return the created project")
    log(f"Auto-created project via browser server: {name} [{genre}] at {project_path}")
    return project


# ---------------------------------------------------------------------------
# Ingest
# ---------------------------------------------------------------------------

def ingest(transcript_path: Path, project_root: Path):
    claude_md = project_root / "CLAUDE.md"
    log(f"Ingesting: {transcript_path.name} → {project_root.name}")
    prompt = (
        f"New transcript at {transcript_path}. "
        f"Follow the INGEST procedure in {claude_md}. "
        "Do not modify files directly. "
        "Return every wiki file you want to create or update using this exact repeated block format:\n"
        "<<<WIKI_WRITE_FILE\n"
        "wiki/path/from/project-root.md\n"
        "<<<WIKI_WRITE_CONTENT\n"
        "[full file contents]\n"
        "<<<WIKI_WRITE_END\n"
        "Only include files under wiki/. "
        "Return complete file contents for each touched file, one block per file, with no code fences."
    )
    output, returncode, agent_used = run_agent_with_codex_fallback(
        prompt=prompt,
        cwd=WIKI_ROOT,
        claude_timeout_sec=CLAUDE_INGEST_TIMEOUT_SEC,
        label=f"ingest {transcript_path.name} -> {project_root.name}",
    )

    detail_path = log_detail_block(
        f"INGEST OUTPUT ({agent_used}): {transcript_path.name} → {project_root.name}",
        output or "(no stdout/stderr captured)",
    )
    if returncode != 0 or agent_used != "claude":
        log(f"Ingest detail saved to watch-detail/{detail_path.name} for {transcript_path.name}")

    if returncode != 0:
        log(f"Ingest failed via {agent_used} for {transcript_path.name} — queuing for retry")
        add_to_queue(
            transcript_path, project_root.name, 0.0,
            f"ingest via {agent_used} failed or was blocked — retry when Claude is available",
            auto_retry=True,
            queue_stage="ingest",
        )
    else:
        try:
            apply_result = api_post_json(
                f"/api/projects/{project_root.name}/watcher-ingest-apply",
                {
                    "output": output,
                    "agent": agent_used,
                    "transcriptPath": str(transcript_path),
                },
                timeout_sec=120,
            )
            applied_files = apply_result.get("appliedFiles") or []
            mark_transcript_status(transcript_path, "ingested", routed_project=project_root.name)
            resolve_queue_entry(transcript_path, f"auto-retried successfully → **{project_root.name}**")
            log(
                f"Ingest complete via {agent_used}: {transcript_path.name} "
                f"({len(applied_files)} coordinated file writes)"
            )
            if should_regenerate_calendar(applied_files):
                try:
                    regenerate_calendar()
                except Exception as e:
                    log(f"Calendar regeneration failed (non-fatal): {e}")
        except Exception as exc:
            status_code = getattr(exc, "status_code", None)
            payload = getattr(exc, "payload", {}) or {}
            if status_code == 409 or payload.get("outcome") == "rejected-stale":
                reason = "ingest apply hit a stale file — retry automatically after newer writes settle"
                auto_retry = True
            else:
                reason = f"ingest apply failed after agent output: {exc}"
                auto_retry = False
            log(f"Ingest apply failed for {transcript_path.name}: {exc}")
            add_to_queue(
                transcript_path,
                project_root.name,
                0.0,
                reason,
                auto_retry=auto_retry,
                queue_stage="ingest",
            )


def should_regenerate_calendar(applied_files: list[dict]) -> bool:
    for item in applied_files or []:
        relative_path = str(item.get("relativePath") or "").replace("\\", "/").strip().lower()
        if relative_path.startswith(CALENDAR_RELEVANT_PREFIXES):
            return True
    return False


def process_transcript(transcript: Path):
    projects = load_projects()

    # Only one project — skip librarian overhead
    if len(projects) == 1:
        if maybe_complete_todo_task_from_transcript(transcript, projects[0]):
            return
        ingest(transcript, Path(projects[0]["path"]))
        return

    project_name, confidence, reason, extra, auto_retry = librarian_route(transcript)

    if project_name == "new":
        if confidence >= NEW_PROJECT_THRESHOLD:
            genre = extra.get("suggested_genre", "general")
            new_project = create_project(
                extra["suggested_name"], extra["suggested_description"], genre
            )
            ingest(transcript, Path(new_project["path"]))
        else:
            add_to_queue(
                transcript,
                "new",
                confidence,
                reason,
                extra,
                auto_retry=auto_retry,
                queue_stage="librarian",
            )
        return

    matched = next((p for p in projects if p["name"] == project_name), None)
    if matched and confidence >= CONFIDENCE_THRESHOLD:
        log(f"Routing to {project_name} ({int(confidence * 100)}%): {reason}")
        if maybe_complete_todo_task_from_transcript(transcript, matched):
            return
        ingest(transcript, Path(matched["path"]))
    else:
        add_to_queue(
            transcript,
            project_name,
            confidence,
            reason,
            auto_retry=auto_retry,
            queue_stage="librarian",
        )


def retry_auto_retry_queue_once():
    now = time.time()
    candidates: list[Path] = []
    for transcript in sorted(SOURCES.glob("*.md"), key=lambda path: path.stat().st_mtime):
        data = read_transcript_frontmatter(transcript)
        if data.get("status") != "queued":
            continue
        if data.get("auto_retry", "").lower() != "true":
            continue
        last_retry_at = data.get("last_retry_at", "")
        if last_retry_at:
            try:
                last_retry_ts = datetime.fromisoformat(last_retry_at.replace("Z", "+00:00")).timestamp()
            except ValueError:
                last_retry_ts = 0.0
            if last_retry_ts and (now - last_retry_ts) < AUTO_RETRY_INTERVAL_SEC:
                continue
        candidates.append(transcript)

    if not candidates:
        return

    transcript = candidates[0]
    key = str(transcript.resolve())
    if key in _in_flight:
        return

    data = read_transcript_frontmatter(transcript)
    queue_stage = data.get("queue_stage", "librarian")
    routed_project = data.get("routed_project", "").strip()
    retry_count = int(data.get("retry_count", "0") or "0") + 1
    mark_transcript_status(
        transcript,
        "queued",
        routed_project=routed_project or None,
        auto_retry=True,
        queue_stage=queue_stage,
        retry_count=retry_count,
        last_retry_at=datetime.now().isoformat(),
    )

    _in_flight.add(key)
    try:
        log(f"Retrying queued transcript automatically ({queue_stage}, attempt {retry_count}): {transcript.name}")
        if queue_stage == "ingest" and routed_project:
            matched = next((p for p in load_projects() if p["name"] == routed_project), None)
            if matched:
                ingest(transcript, Path(matched["path"]))
                return
            log(f"Queued ingest retry could not find project {routed_project} for {transcript.name}; falling back to librarian")
        process_transcript(transcript)
    finally:
        _in_flight.discard(key)


# ---------------------------------------------------------------------------
# Main handler
# ---------------------------------------------------------------------------

def wait_for_valid(path: Path, interval: float = 2.0, retries: int = 15) -> bool:
    """Poll until ffprobe can successfully read the file (moov atom present and complete).
    Returns True when the file is valid, False if retries are exhausted."""
    for attempt in range(1, retries + 1):
        try:
            result = subprocess.run(
                ["ffprobe", "-v", "error", "-show_entries", "format=duration",
                 "-of", "default=noprint_wrappers=1:nokey=1", str(path)],
                capture_output=True, timeout=10
            )
            if result.returncode == 0:
                return True
        except (subprocess.TimeoutExpired, FileNotFoundError):
            pass
        log(f"{path.name} not ready yet (attempt {attempt}/{retries}), waiting {interval}s...")
        time.sleep(interval)
    return False


def path_key(path: Path) -> str:
    return str(path.resolve())


def file_fingerprint(path: Path) -> tuple[int, int] | None:
    try:
        stat = path.stat()
    except OSError:
        return None
    return int(stat.st_size), int(stat.st_mtime_ns)


def should_skip_unreadable_audio_retry(path: Path) -> bool:
    fingerprint = file_fingerprint(path)
    if fingerprint is None:
        return False
    return _unreadable_audio.get(path_key(path)) == fingerprint


def remember_unreadable_audio(path: Path):
    fingerprint = file_fingerprint(path)
    if fingerprint is None:
        return
    _unreadable_audio[path_key(path)] = fingerprint


def clear_unreadable_audio(path: Path):
    _unreadable_audio.pop(path_key(path), None)


def recover_stale_pending_transcript_once():
    now = time.time()
    for transcript in sorted(SOURCES.glob("*.md"), key=lambda path: path.stat().st_mtime, reverse=True):
        key = path_key(transcript)
        if key in _in_flight:
            continue
        data = read_transcript_frontmatter(transcript)
        if data.get("status") != "pending":
            continue
        try:
            age_sec = now - transcript.stat().st_mtime
        except OSError:
            continue
        if age_sec < STALE_PENDING_RECOVERY_AGE_SEC:
            continue

        _in_flight.add(key)
        try:
            log(f"Recovering stale pending transcript: {transcript.name}")
            process_transcript(transcript)
        except Exception as exc:
            log(f"Stale pending transcript recovery failed for {transcript.name}: {exc}")
        finally:
            _in_flight.discard(key)
        return


def handle_audio(src_path: str):
    path = Path(src_path)
    if path.suffix.lower() not in AUDIO_EXTENSIONS:
        return
    if path.name.startswith(IGNORED_INCOMING_PREFIXES):
        log(f"Ignoring transient incoming file: {path.name}")
        return
    if should_skip_unreadable_audio_retry(path):
        return
    key = path_key(path)
    if key in _in_flight:
        return
    _in_flight.add(key)
    try:
        if not wait_for_valid(path):
            log(f"Timed out waiting for {path.name} to become readable — skipping")
            remember_unreadable_audio(path)
            return

        clear_unreadable_audio(path)
        transcript = transcribe(path)
        if not transcript:
            return

        transcript_key = path_key(transcript)
        if transcript_key in _in_flight:
            return
        _in_flight.add(transcript_key)
        try:
            process_transcript(transcript)
        finally:
            _in_flight.discard(transcript_key)
    finally:
        _in_flight.discard(key)


class AudioHandler(FileSystemEventHandler):
    def on_created(self, event):
        if event.is_directory:
            return
        handle_audio(event.src_path)

    def on_moved(self, event):
        # Syncthing writes .syncthing.*.tmp then renames to final filename
        if event.is_directory:
            return
        handle_audio(event.dest_path)


if __name__ == "__main__":
    INCOMING.mkdir(parents=True, exist_ok=True)
    log(f"Monitoring {INCOMING}...")
    observer = Observer()
    observer.schedule(AudioHandler(), str(INCOMING), recursive=False)
    observer.start()
    try:
        while True:
            recover_stale_pending_transcript_once()
            retry_auto_retry_queue_once()
            time.sleep(1)
    except KeyboardInterrupt:
        observer.stop()
    observer.join()
