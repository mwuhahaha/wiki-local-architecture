#!/usr/bin/env python3

import argparse
import importlib.util
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path
from urllib import request


ROOT = Path(__file__).resolve().parents[5]
DEFAULT_SERVER_BASE_URL = os.environ.get("YOUTUBE_IMPORT_SERVER_BASE_URL", "http://127.0.0.1:3080").rstrip("/")
TMP_ROOT = Path(os.environ.get("YOUTUBE_IMPORT_TMP_ROOT", "/tmp"))
YOUTUBE_SKILL_SCRIPT = ROOT / "plugins" / "agent-workbench" / "skills" / "youtube-audio-transcript" / "scripts" / "fetch_youtube_transcript_bundle.py"
AUDIO_TRANSCRIPTION_SCRIPT = ROOT / "plugins" / "agent-workbench" / "skills" / "audio-transcription" / "scripts" / "run_audio_transcription.py"
CLEANUP_SCRIPT = ROOT / "plugins" / "agent-workbench" / "skills" / "transcript-cleanup" / "scripts" / "cleanup_transcript.py"
ENTITY_APPLY_SCRIPT = ROOT / "plugins" / "agent-workbench" / "skills" / "transcript-entity-correction" / "scripts" / "apply_entity_corrections.py"
WATCH_SCRIPT = ROOT / "scripts" / "watch.py"
DEFAULT_CODEX_COMMAND = os.environ.get("YOUTUBE_IMPORT_CODEX_COMMAND", "codex")

NON_TERMINAL_STEPS = {
    "download_pending",
    "download_in_progress",
    "download_complete",
    "transcription_pending",
    "transcription_in_progress",
    "transcription_complete",
    "cleanup_pending",
    "cleanup_in_progress",
    "cleanup_complete",
    "entity_correction_pending",
    "entity_correction_in_progress",
    "entity_correction_complete",
    "wiki_routing_pending",
    "wiki_routing_in_progress",
    "wiki_ingest_pending",
    "wiki_ingest_in_progress",
    "wiki_ingest_complete",
}


def now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def extract_video_id(url: str) -> str:
    match = re.search(r"(?:v=|youtu\.be/)([A-Za-z0-9_-]{6,})", url)
    if match:
        return match.group(1)
    raise ValueError("Could not extract YouTube video id from URL")


def import_module(path: Path, name: str):
    spec = importlib.util.spec_from_file_location(name, str(path))
    module = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    spec.loader.exec_module(module)
    return module


def http_json(method: str, url: str, payload: dict | None = None, timeout: int = 30) -> dict:
    data = None
    headers = {"Accept": "application/json"}
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = request.Request(url, data=data, headers=headers, method=method.upper())
    with request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def is_pid_alive(pid: int | None) -> bool:
    if not pid or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


class Orchestrator:
    def __init__(self, args: argparse.Namespace):
        self.args = args
        self.video_id = args.run_id or extract_video_id(args.url)
        self.run_root = Path(args.run_root).resolve() if args.run_root else TMP_ROOT / f"youtube-import-{self.video_id}"
        self.media_dir = self.run_root / "media"
        self.transcription_dir = self.run_root / "transcription"
        self.cleanup_dir = self.run_root / "cleanup"
        self.correction_dir = self.run_root / "correction"
        self.final_dir = self.run_root / "final"
        self.logs_dir = self.run_root / "logs"
        self.state_path = self.run_root / "state.json"
        self.progress_path = self.run_root / "progress.log"
        self.receipt_path = self.run_root / "receipt.json"
        self.lock_path = self.run_root / "run.lock"
        self.pid_path = self.run_root / "run.pid"
        self.download_result_path = self.media_dir / "download-result.json"
        self.raw_transcript_path = self.transcription_dir / "raw-transcript.txt"
        self.cleanup_receipt_path = self.cleanup_dir / "cleanup-receipt.json"
        self.cleaned_transcript_path = self.cleanup_dir / "cleaned-transcript.txt"
        self.entity_receipt_path = self.correction_dir / "entity-correction-receipt.json"
        self.corrected_transcript_path = self.correction_dir / "corrected-transcript.txt"
        self.final_result_path = self.final_dir / "wiki-ingest-result.json"
        self.state = {}
        self.ensure_dirs()

    def ensure_dirs(self) -> None:
        for directory in [
            self.run_root,
            self.media_dir,
            self.transcription_dir,
            self.cleanup_dir,
            self.correction_dir,
            self.final_dir,
            self.logs_dir,
        ]:
            directory.mkdir(parents=True, exist_ok=True)

    def log(self, message: str) -> None:
        line = f"[{now_iso()}] {message}"
        with self.progress_path.open("a", encoding="utf-8") as handle:
            handle.write(line + "\n")
        if self.args.mode == "interactive":
            print(line, flush=True)

    def load_state(self) -> None:
        if self.state_path.exists():
            self.state = json.loads(self.state_path.read_text(encoding="utf-8"))
        else:
            self.state = {
                "runId": self.video_id,
                "videoId": self.video_id,
                "sourceUrl": self.args.url,
                "currentStep": "download_pending",
                "status": "pending",
                "project": self.args.project or "",
                "category": self.args.category or "",
                "titleHint": self.args.title_hint or "",
                "instructions": self.args.instructions or "",
                "serverBaseUrl": self.args.server_base_url,
                "paths": {
                    "runRoot": str(self.run_root),
                    "statePath": str(self.state_path),
                    "progressLog": str(self.progress_path),
                    "receiptPath": str(self.receipt_path),
                    "mediaDir": str(self.media_dir),
                    "transcriptionDir": str(self.transcription_dir),
                    "cleanupDir": str(self.cleanup_dir),
                    "correctionDir": str(self.correction_dir),
                    "finalDir": str(self.final_dir),
                    "rawTranscriptPath": str(self.raw_transcript_path),
                    "cleanedTranscriptPath": str(self.cleaned_transcript_path),
                    "correctedTranscriptPath": str(self.corrected_transcript_path),
                },
                "metadata": {},
                "subagentStatus": {},
                "errors": [],
                "startedAt": now_iso(),
                "lastUpdatedAt": now_iso(),
            }

    def save_state(self) -> None:
        self.state["pid"] = os.getpid()
        self.state["lastUpdatedAt"] = now_iso()
        self.state_path.write_text(json.dumps(self.state, indent=2) + "\n", encoding="utf-8")
        self.pid_path.write_text(str(os.getpid()), encoding="utf-8")

    def acquire_lock(self) -> None:
        stale = False
        if self.lock_path.exists():
            try:
                lock = json.loads(self.lock_path.read_text(encoding="utf-8"))
            except json.JSONDecodeError:
                lock = {}
            lock_pid = int(lock.get("pid") or 0)
            if lock_pid and lock_pid != os.getpid() and is_pid_alive(lock_pid):
                self.log(f"Another orchestrator process is active for {self.video_id} (pid {lock_pid}); exiting.")
                raise SystemExit(0)
            stale = True
        if stale:
            self.log("Found stale lock file; replacing it.")
        payload = {"pid": os.getpid(), "runId": self.video_id, "updatedAt": now_iso()}
        self.lock_path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")

    def release_lock(self) -> None:
        if self.lock_path.exists():
            try:
                self.lock_path.unlink()
            except OSError:
                pass

    def set_step(self, step: str, *, error: str = "") -> None:
        self.state["currentStep"] = step
        if step == "failed":
            self.state["status"] = "failed"
            if error:
                self.state.setdefault("errors", []).append({"at": now_iso(), "message": error})
        elif step == "finalized":
            self.state["status"] = "completed"
        else:
            self.state["status"] = "running"
        self.save_state()

    def detect_state(self) -> None:
        state = self.state
        if self.final_result_path.exists():
            state["currentStep"] = "finalized"
            state["status"] = "completed"
            self.save_state()
            return
        if self.download_result_path.exists():
            state["currentStep"] = "download_complete"
        else:
            state["currentStep"] = "download_pending"
        if self.raw_transcript_path.exists() and self.raw_transcript_path.stat().st_size > 0:
            state["currentStep"] = "transcription_complete"
        if self.cleaned_transcript_path.exists() and self.cleaned_transcript_path.stat().st_size > 0:
            state["currentStep"] = "cleanup_complete"
        if self.corrected_transcript_path.exists() and self.corrected_transcript_path.stat().st_size > 0:
            state["currentStep"] = "entity_correction_complete"
        if state.get("selectedProject"):
            state["currentStep"] = "wiki_routing_in_progress"
        if state.get("wikiIngest", {}).get("status") == "completed":
            state["currentStep"] = "wiki_ingest_complete"
        if state["currentStep"] in NON_TERMINAL_STEPS:
            state["status"] = "running"
        self.save_state()

    def monitor_process(self, stage: str, command: list[str], *, cwd: Path | None = None, env: dict | None = None, output_json_path: Path | None = None) -> dict:
        log_path = self.logs_dir / f"{stage}.log"
        with log_path.open("a", encoding="utf-8") as handle:
            handle.write(f"[{now_iso()}] Starting: {' '.join(command)}\n")
            handle.flush()
            process = subprocess.Popen(
                command,
                cwd=str(cwd or ROOT),
                env=env or os.environ.copy(),
                stdout=handle,
                stderr=subprocess.STDOUT,
                stdin=subprocess.DEVNULL,
            )
            self.state["subagentStatus"][stage] = {
                "pid": process.pid,
                "status": "running",
                "logPath": str(log_path),
                "startedAt": now_iso(),
            }
            self.save_state()
            last_poll = 0.0
            while True:
                code = process.poll()
                now = time.time()
                if code is not None:
                    break
                if now - last_poll >= self.args.poll_seconds:
                    last_poll = now
                    self.state["subagentStatus"][stage]["lastPolledAt"] = now_iso()
                    self.save_state()
                    self.log(f"Worker {stage} still running (pid {process.pid}).")
                time.sleep(1)
            self.state["subagentStatus"][stage]["status"] = "completed" if code == 0 else "failed"
            self.state["subagentStatus"][stage]["finishedAt"] = now_iso()
            self.state["subagentStatus"][stage]["exitCode"] = code
            self.save_state()
        if code != 0:
            raise RuntimeError(f"{stage} worker failed with exit {code}")
        if output_json_path and output_json_path.exists():
            return json.loads(output_json_path.read_text(encoding="utf-8"))
        return {}

    def run_download(self) -> None:
        if self.download_result_path.exists():
            self.log("Download artifacts already exist; skipping download stage.")
            self.set_step("download_complete")
            return
        self.set_step("download_in_progress")
        output_path = self.media_dir / "download-worker-output.json"
        command = [
            "python3",
            str(__file__),
            "--worker-stage",
            "download",
            "--url",
            self.args.url,
            "--run-root",
            str(self.run_root),
            "--output-json",
            str(output_path),
        ]
        result = self.monitor_process("download", command, output_json_path=output_path)
        self.state["metadata"] = result.get("metadata") or {}
        self.state["downloadedMediaPath"] = result.get("downloadedMediaPath") or ""
        self.state["mediaPath"] = result.get("mediaPath") or result.get("downloadedMediaPath") or ""
        self.state["download"] = result
        self.download_result_path.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
        self.set_step("download_complete")

    def run_transcription(self) -> None:
        if self.raw_transcript_path.exists() and self.raw_transcript_path.stat().st_size > 0:
            self.log("Raw transcript already exists; skipping transcription stage.")
            self.set_step("transcription_complete")
            return
        media_path = Path(self.state.get("mediaPath") or "")
        if not media_path.exists():
            raise RuntimeError("Cannot start transcription without downloaded media")
        self.set_step("transcription_in_progress")
        receipt_path = self.transcription_dir / "transcription-receipt.json"
        run_root = self.transcription_dir / "audio-transcription-run"
        command = [
            "python3",
            str(AUDIO_TRANSCRIPTION_SCRIPT),
            str(media_path),
            "--provider",
            "whisper.cpp",
            "--mode",
            "background",
            "--no-detach",
            "--run-root",
            str(run_root),
            "--final-transcript",
            str(self.raw_transcript_path),
            "--receipt-path",
            str(receipt_path),
        ]
        self.monitor_process("transcription", command)
        self.state["transcription"] = {
            "receiptPath": str(receipt_path),
            "runRoot": str(run_root),
            "transcriptPath": str(self.raw_transcript_path),
        }
        self.set_step("transcription_complete")

    def run_cleanup(self) -> None:
        if self.cleaned_transcript_path.exists() and self.cleaned_transcript_path.stat().st_size > 0:
            self.log("Cleaned transcript already exists; skipping cleanup stage.")
            self.set_step("cleanup_complete")
            return
        self.set_step("cleanup_in_progress")
        command = [
            "python3",
            str(CLEANUP_SCRIPT),
            "--input",
            str(self.raw_transcript_path),
            "--output",
            str(self.cleaned_transcript_path),
            "--receipt",
            str(self.cleanup_receipt_path),
        ]
        self.monitor_process("cleanup", command)
        self.state["cleanup"] = {
            "receiptPath": str(self.cleanup_receipt_path),
            "cleanedTranscriptPath": str(self.cleaned_transcript_path),
        }
        self.set_step("cleanup_complete")

    def run_entity_correction(self) -> None:
        if self.corrected_transcript_path.exists() and self.corrected_transcript_path.stat().st_size > 0:
            self.log("Corrected transcript already exists; skipping entity-correction stage.")
            self.set_step("entity_correction_complete")
            return
        self.set_step("entity_correction_in_progress")
        output_path = self.correction_dir / "entity-worker-output.json"
        command = [
            "python3",
            str(__file__),
            "--worker-stage",
            "entity-correction",
            "--run-root",
            str(self.run_root),
            "--input-path",
            str(self.cleaned_transcript_path),
            "--output-path",
            str(self.corrected_transcript_path),
            "--receipt-path",
            str(self.entity_receipt_path),
            "--output-json",
            str(output_path),
            "--url",
            self.args.url,
        ]
        if self.state.get("metadata", {}).get("title"):
            command.extend(["--title-hint", str(self.state["metadata"]["title"])])
        result = self.monitor_process("entity-correction", command, output_json_path=output_path)
        self.state["entityCorrection"] = result
        self.set_step("entity_correction_complete")

    def run_routing(self) -> None:
        if self.state.get("selectedProject"):
            self.log("Project routing already resolved; skipping routing stage.")
            return
        self.set_step("wiki_routing_in_progress")
        output_path = self.final_dir / "routing-result.json"
        command = [
            "python3",
            str(__file__),
            "--worker-stage",
            "route",
            "--run-root",
            str(self.run_root),
            "--input-path",
            str(self.corrected_transcript_path),
            "--output-json",
            str(output_path),
        ]
        if self.args.project:
            command.extend(["--project", self.args.project])
        result = self.monitor_process("wiki-routing", command, output_json_path=output_path)
        self.state["selectedProject"] = result.get("project") or self.args.project or ""
        self.state["routing"] = result
        self.set_step("wiki_ingest_pending")

    def run_wiki_ingest(self) -> None:
        if self.final_result_path.exists():
            self.log("Wiki ingest result already exists; skipping wiki-ingest stage.")
            self.set_step("finalized")
            return
        project = self.state.get("selectedProject") or self.args.project
        if not project:
            raise RuntimeError("No selected project available for wiki ingest")
        self.set_step("wiki_ingest_in_progress")
        output_path = self.final_dir / "wiki-ingest-worker-output.json"
        command = [
            "python3",
            str(__file__),
            "--worker-stage",
            "wiki-ingest",
            "--run-root",
            str(self.run_root),
            "--project",
            str(project),
            "--server-base-url",
            self.args.server_base_url,
            "--input-path",
            str(self.corrected_transcript_path),
            "--output-json",
            str(output_path),
            "--url",
            self.args.url,
        ]
        if self.state.get("metadata", {}).get("title"):
            command.extend(["--title-hint", str(self.state["metadata"]["title"])])
        if self.args.instructions:
            command.extend(["--instructions", self.args.instructions])
        if self.args.category or self.state.get("category"):
            command.extend(["--category", self.args.category or self.state.get("category", "")])
        result = self.monitor_process("wiki-ingest", command, output_json_path=output_path)
        self.final_result_path.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
        self.state["wikiIngest"] = result
        self.set_step("wiki_ingest_complete")
        self.write_receipt()
        self.set_step("finalized")

    def write_receipt(self) -> None:
        receipt = {
            "runId": self.video_id,
            "videoId": self.video_id,
            "sourceUrl": self.args.url,
            "instructions": self.args.instructions or "",
            "project": self.state.get("selectedProject") or self.args.project or "",
            "downloadedMediaPath": self.state.get("downloadedMediaPath") or "",
            "mediaPath": self.state.get("mediaPath") or "",
            "rawTranscriptPath": str(self.raw_transcript_path),
            "cleanedTranscriptPath": str(self.cleaned_transcript_path),
            "correctedTranscriptPath": str(self.corrected_transcript_path),
            "wikiIngest": self.state.get("wikiIngest") or {},
            "finishedAt": now_iso(),
        }
        self.receipt_path.write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")

    def run(self) -> int:
        self.load_state()
        self.acquire_lock()
        try:
            self.detect_state()
            if self.state.get("currentStep") == "finalized":
                self.log("Run already finalized; nothing to do.")
                return 0
            self.run_download()
            self.run_transcription()
            self.run_cleanup()
            self.run_entity_correction()
            self.run_routing()
            self.run_wiki_ingest()
            return 0
        except Exception as exc:
            self.log(f"Run failed: {exc}")
            self.set_step("failed", error=str(exc))
            return 1
        finally:
            self.release_lock()


def worker_download(args: argparse.Namespace) -> dict:
    youtube = import_module(YOUTUBE_SKILL_SCRIPT, "youtube_bundle_worker")
    run_root = Path(args.run_root).resolve()
    media_dir = run_root / "media"
    media_dir.mkdir(parents=True, exist_ok=True)
    html_text = youtube.fetch_text(args.url)
    metadata = {
        "url": args.url,
        "videoId": youtube.extract_video_id(args.url),
        "title": youtube.extract_meta_property(html_text, "og:title") or youtube.extract_html_title(html_text),
        "description": youtube.extract_meta_property(html_text, "og:description") or "",
        "channel": youtube.extract_meta_itemprop(html_text, "author") or youtube.extract_meta_property(html_text, "og:site_name"),
        "publishedAt": youtube.extract_meta_itemprop(html_text, "datePublished") or youtube.extract_meta_property(html_text, "video:release_date"),
    }
    media_path = youtube.download_media_via_ytdlp(args.url, media_dir)
    if not media_path:
        raise RuntimeError("download_media_via_ytdlp did not produce a media file")
    wav_path = youtube.convert_to_wav(media_path, media_dir)
    result = {
        "metadata": metadata,
        "downloadedMediaPath": media_path,
        "mediaPath": wav_path,
        "mediaDir": str(media_dir),
        "downloadedAt": now_iso(),
    }
    Path(args.output_json).write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(result, indent=2))
    return result


def build_entity_prompt(input_text: str, url: str, title_hint: str) -> str:
    return "\n".join(
        [
            "Review this transcript for likely entity-name mistakes only.",
            "Return JSON only. No markdown or commentary.",
            "Allowed top-level keys exactly: groups, unresolved.",
            "Each group must contain: groupId, originalVariants, replacement, entityType, confidence, evidence, sources, approved, mode.",
            "Only include high-confidence corrections that are safe to auto-apply in a background run.",
            "If no safe corrections exist, return an empty groups array.",
            f"Source URL: {url}",
            f"Title hint: {title_hint or '(none)'}",
            "",
            "Transcript:",
            input_text[:14000],
        ]
    )


def parse_first_json_object(text: str) -> dict:
    decoder = json.JSONDecoder()
    for index, char in enumerate(text):
        if char != "{":
            continue
        try:
            parsed, _ = decoder.raw_decode(text[index:])
            if isinstance(parsed, dict):
                return parsed
        except json.JSONDecodeError:
            continue
    raise ValueError("No JSON object found in output")


def worker_entity_correction(args: argparse.Namespace) -> dict:
    input_path = Path(args.input_path).resolve()
    output_path = Path(args.output_path).resolve()
    receipt_path = Path(args.receipt_path).resolve()
    input_text = input_path.read_text(encoding="utf-8", errors="replace")
    prompt = build_entity_prompt(input_text, args.url, args.title_hint or "")
    command = [DEFAULT_CODEX_COMMAND, "exec", "--skip-git-repo-check", "--full-auto", "-C", str(ROOT), "--", prompt]
    try:
        result = subprocess.run(command, capture_output=True, text=True, check=True, cwd=str(ROOT))
        payload = parse_first_json_object(result.stdout or result.stderr or "")
    except Exception:
        payload = {"groups": [], "unresolved": [{"reason": "entity-correction-worker-fallback-noop"}]}
    groups = payload.get("groups") or []
    for group in groups:
        group.setdefault("approved", True)
        group.setdefault("mode", "auto-applied")
    receipt = {
        "groups": groups,
        "unresolved": payload.get("unresolved") or [],
    }
    receipt_path.parent.mkdir(parents=True, exist_ok=True)
    receipt_path.write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")
    subprocess.run(
        [
            "python3",
            str(ENTITY_APPLY_SCRIPT),
            "--input",
            str(input_path),
            "--receipt",
            str(receipt_path),
            "--output",
            str(output_path),
        ],
        check=True,
        capture_output=True,
        text=True,
    )
    result = {
        "receiptPath": str(receipt_path),
        "outputPath": str(output_path),
        "groupCount": len(groups),
        "applied": len(groups),
    }
    Path(args.output_json).write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(result, indent=2))
    return result


def worker_route(args: argparse.Namespace) -> dict:
    if args.project:
        result = {"project": args.project, "confidence": 1.0, "reason": "explicit-project"}
        Path(args.output_json).write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
        print(json.dumps(result, indent=2))
        return result
    watch = import_module(WATCH_SCRIPT, "watch_module_for_youtube_orchestrator")
    project, confidence, reason, extra, auto_retry = watch.librarian_route(Path(args.input_path).resolve())
    if project == "new":
        raise RuntimeError("librarian_route suggested a new project; orchestrator does not auto-create projects")
    result = {
        "project": project,
        "confidence": confidence,
        "reason": reason,
        "extra": extra,
        "autoRetry": auto_retry,
    }
    Path(args.output_json).write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(result, indent=2))
    return result


def default_category_for_project(project_name: str, server_base_url: str) -> str:
    payload = http_json("GET", f"{server_base_url}/api/projects")
    project = next((item for item in payload.get("projects") or [] if item.get("name") == project_name), None)
    if not project:
        return "notes"
    categories = [str(item).strip().lower() for item in (project.get("categories") or []) if str(item).strip()]
    genre = str(project.get("genre") or "").strip().lower()
    preferences = {
        "event": ["talks", "conversations", "events", "resources", "notes", "root"],
        "personal-journal": ["entries", "chapters", "notes", "root"],
        "to-do-list": ["notes", "tasks", "resources", "root"],
        "research": ["resources", "notes", "topics", "root"],
        "general": ["resources", "notes", "topics", "root"],
    }.get(genre, ["resources", "notes", "root"])
    for category in preferences:
        if category in categories:
            return category
    return categories[0] if categories else "notes"


def worker_wiki_ingest(args: argparse.Namespace) -> dict:
    input_path = Path(args.input_path).resolve()
    transcript_text = input_path.read_text(encoding="utf-8", errors="replace")
    category = args.category or default_category_for_project(args.project, args.server_base_url)
    instructions = "\n".join(
        [
            f"Source URL: {args.url}",
            "This content came from the YouTube URL import orchestrator.",
            "Use the provided processed transcript as the primary input.",
            f"Default category: {category}",
            f"Operator notes: {args.instructions}" if args.instructions else "",
        ]
    ).strip()
    payload = {
        "category": category,
        "titleHint": args.title_hint or "",
        "instructions": instructions,
        "importFileContent": transcript_text,
        "importFileName": f"{Path(args.url).name or 'youtube-transcript'}.txt",
        "sourceUrl": args.url,
        "prefetchedImportedUrlText": "\n".join(
            [
                "## Imported YouTube",
                "",
                f"Source: {args.url}",
                "",
                f"Title: {args.title_hint or ''}".rstrip(),
                "",
                transcript_text[:12000],
            ]
        ).strip()
        + "\n",
        "prefetchedImportedUrlMetadata": {
            "url": args.url,
            "title": args.title_hint or "",
            "description": "",
            "publishedAt": "",
        },
    }
    start = http_json("POST", f"{args.server_base_url}/api/projects/{args.project}/create-with-ai", payload, timeout=60)
    job_id = str(start.get("jobId") or "").strip()
    if not job_id:
        raise RuntimeError("create-with-ai did not return a jobId")
    final_data = {}
    for _ in range(args.ingest_poll_attempts):
        time.sleep(args.poll_seconds)
        data = http_json("GET", f"{args.server_base_url}/api/projects/{args.project}/create-with-ai/{job_id}", timeout=60)
        status = str(data.get("status") or "").strip().lower()
        if status == "completed":
            final_data = data
            break
        if status == "failed":
            raise RuntimeError(data.get("error") or "create-with-ai job failed")
    if not final_data:
        raise RuntimeError("Timed out waiting for create-with-ai job completion")
    result = {
        "project": args.project,
        "jobId": job_id,
        "pageId": final_data.get("pageId") or "",
        "title": final_data.get("title") or "",
        "status": "completed",
        "usedExistingAppPath": True,
        "category": category,
    }
    Path(args.output_json).write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(result, indent=2))
    return result


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("positional_url", nargs="?")
    parser.add_argument("--url")
    parser.add_argument("--project", default="")
    parser.add_argument("--category", default="")
    parser.add_argument("--title-hint", default="")
    parser.add_argument("--instructions", default="")
    parser.add_argument("--server-base-url", default=DEFAULT_SERVER_BASE_URL)
    parser.add_argument("--run-id", default="")
    parser.add_argument("--run-root", default="")
    parser.add_argument("--mode", choices=["background", "interactive"], default="background")
    parser.add_argument("--poll-seconds", type=int, default=5)
    parser.add_argument("--ingest-poll-attempts", type=int, default=240)
    parser.add_argument("--worker-stage", choices=["download", "entity-correction", "route", "wiki-ingest"], default="")
    parser.add_argument("--input-path", default="")
    parser.add_argument("--output-path", default="")
    parser.add_argument("--receipt-path", default="")
    parser.add_argument("--output-json", default="")
    args = parser.parse_args()
    args.url = args.url or args.positional_url or ""
    if not args.url and not args.worker_stage:
        parser.error("A YouTube URL is required")
    return args


def main() -> int:
    args = parse_args()
    if args.worker_stage == "download":
        worker_download(args)
        return 0
    if args.worker_stage == "entity-correction":
        worker_entity_correction(args)
        return 0
    if args.worker_stage == "route":
        worker_route(args)
        return 0
    if args.worker_stage == "wiki-ingest":
        worker_wiki_ingest(args)
        return 0
    orchestrator = Orchestrator(args)
    return orchestrator.run()


if __name__ == "__main__":
    raise SystemExit(main())
