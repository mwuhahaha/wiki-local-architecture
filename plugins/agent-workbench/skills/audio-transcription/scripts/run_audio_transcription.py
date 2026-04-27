#!/usr/bin/env python3

import argparse
import json
import math
import os
import shlex
import shutil
import subprocess
import sys
import time
import uuid
from dataclasses import dataclass
from pathlib import Path


ROOT = Path(__file__).resolve().parents[5]
WHISPER_BIN = ROOT / "scripts" / "whisper.cpp" / "build" / "bin" / "whisper-cli"
WHISPER_MODEL = ROOT / "scripts" / "whisper.cpp" / "models" / "ggml-small.en.bin"
WHISPER_LIB_DIRS = [
    str(ROOT / "scripts" / "whisper.cpp" / "build" / "src"),
    str(ROOT / "scripts" / "whisper.cpp" / "build" / "ggml" / "src"),
]
DEFAULT_THREADS = 4
DEFAULT_WORKERS = 2
CHUNK_THRESHOLD_SECONDS = 40 * 60
CHUNK_SECONDS = 10 * 60
VIDEO_EXTENSIONS = {
    ".mp4", ".mov", ".mkv", ".webm", ".avi", ".m4v", ".flv", ".wmv", ".mpeg", ".mpg",
}


def run_command(command: list[str], env: dict[str, str] | None = None, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(command, capture_output=True, text=True, env=env, check=check)


def resolve_bin(name: str) -> str:
    path = shutil.which(name)
    if not path:
        raise FileNotFoundError(f"Missing required tool: {name}")
    return path


def ffprobe_duration(input_path: Path) -> float:
    ffprobe = resolve_bin("ffprobe")
    result = run_command(
        [
            ffprobe,
            "-v", "error",
            "-show_entries", "format=duration",
            "-of", "default=noprint_wrappers=1:nokey=1",
            str(input_path),
        ]
    )
    return float((result.stdout or "0").strip() or 0)


def format_duration(seconds: float) -> str:
    total = max(0, int(seconds))
    hours, remainder = divmod(total, 3600)
    minutes, secs = divmod(remainder, 60)
    if hours:
        return f"{hours}h {minutes:02d}m {secs:02d}s"
    return f"{minutes}m {secs:02d}s"


def build_whisper_env() -> dict[str, str]:
    env = os.environ.copy()
    parts = [part for part in WHISPER_LIB_DIRS if part]
    if env.get("LD_LIBRARY_PATH", "").strip():
        parts.append(env["LD_LIBRARY_PATH"].strip())
    env["LD_LIBRARY_PATH"] = ":".join(parts)
    return env


def now_ts() -> str:
    return time.strftime("[%Y-%m-%d %H:%M:%S]")


def ensure_audio_input(input_path: Path) -> None:
    if input_path.suffix.lower() in VIDEO_EXTENSIONS:
        raise ValueError(
            f"Input looks like video ({input_path.name}). "
            "This skill does not extract audio from video; provide a local audio file instead."
        )


def next_status_interval(eta_seconds: float | None) -> int:
    if eta_seconds is None:
        return 600
    if eta_seconds <= 10 * 60:
        return 60
    if eta_seconds <= 60 * 60:
        return 300
    return 600


def celebration() -> str:
    return r"""
  \o/  transcript complete  \o/
   |        .-^^^^-.        |
  / \      /_||  ||_\      / \
          /  _    _  \
         |  (o)  (o)  |
         |     ..     |
         |   \____/   |
          \__________/
"""


@dataclass
class ProviderResult:
    ok: bool
    detail: str
    output_path: Path | None = None


class Provider:
    name = "provider"

    def transcribe(self, input_path: Path, output_base: Path, threads: int) -> ProviderResult:
        raise NotImplementedError


class WhisperCppProvider(Provider):
    name = "whisper.cpp"

    def transcribe(self, input_path: Path, output_base: Path, threads: int) -> ProviderResult:
        env = build_whisper_env()
        command = [
            str(WHISPER_BIN),
            "-t", str(threads),
            "-m", str(WHISPER_MODEL),
            "-f", str(input_path),
            "-otxt",
            "-of", str(output_base),
        ]
        result = run_command(command, env=env, check=False)
        log_path = output_base.parent / "logs" / f"{output_base.name}.log"
        log_path.parent.mkdir(parents=True, exist_ok=True)
        log_path.write_text((result.stdout or "") + (result.stderr or ""), encoding="utf-8")
        output_txt = output_base.with_suffix(".txt")
        if result.returncode != 0:
            return ProviderResult(False, f"whisper.cpp failed with exit {result.returncode}")
        if not output_txt.exists() or output_txt.stat().st_size == 0:
            return ProviderResult(False, "whisper.cpp returned successfully but produced an empty transcript")
        return ProviderResult(True, "ok", output_txt)


def get_provider(name: str) -> Provider:
    if name == "whisper.cpp":
        return WhisperCppProvider()
    raise ValueError(f"Unsupported provider: {name}")


class RunState:
    def __init__(self, run_root: Path, interactive: bool):
        self.run_root = run_root
        self.interactive = interactive
        self.progress_log = run_root / "progress.log"
        self.receipt_path = run_root / "receipt.json"
        self.pid_path = run_root / "run.pid"
        self.lock_path = run_root / "run.lock"
        self.notes: list[str] = []
        self.start_time = time.time()
        self.last_status_time = 0.0

    def log(self, message: str) -> None:
        line = f"{now_ts()} {message}"
        with self.progress_log.open("a", encoding="utf-8") as handle:
            handle.write(line + "\n")
        if self.interactive:
            print(line, flush=True)

    def write_receipt(self, payload: dict) -> None:
        self.receipt_path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")


def prompt_detach() -> bool:
    while True:
        answer = input("Run detached and continue even if this session stops? [y/n] ").strip().lower()
        if answer in {"y", "yes"}:
            return True
        if answer in {"n", "no"}:
            return False


def detach_self(args: list[str], run_root: Path) -> None:
    command = [sys.executable, __file__, *args, "--detached-child"]
    stdout_path = run_root / "launcher.stdout.log"
    stderr_path = run_root / "launcher.stderr.log"
    with stdout_path.open("a", encoding="utf-8") as stdout_handle, stderr_path.open("a", encoding="utf-8") as stderr_handle:
        process = subprocess.Popen(
            command,
            start_new_session=True,
            stdout=stdout_handle,
            stderr=stderr_handle,
            stdin=subprocess.DEVNULL,
            cwd=str(ROOT),
        )
    print(
        json.dumps(
            {
                "status": "detached",
                "pid": process.pid,
                "runRoot": str(run_root),
                "progressLog": str(run_root / "progress.log"),
                "receiptPath": str(run_root / "receipt.json"),
                "resumeCommand": " ".join(shlex.quote(part) for part in command),
            },
            indent=2,
        )
    )


def normalize_audio(input_path: Path, output_path: Path) -> None:
    ffmpeg = resolve_bin("ffmpeg")
    run_command(
        [
            ffmpeg,
            "-y",
            "-i", str(input_path),
            "-ar", "16000",
            "-ac", "1",
            str(output_path),
        ]
    )


def split_audio(input_path: Path, chunks_dir: Path) -> list[Path]:
    ffmpeg = resolve_bin("ffmpeg")
    chunks_dir.mkdir(parents=True, exist_ok=True)
    existing = sorted(chunks_dir.glob("chunk_*.wav"))
    if existing:
        return existing
    run_command(
        [
            ffmpeg,
            "-y",
            "-i", str(input_path),
            "-f", "segment",
            "-segment_time", str(CHUNK_SECONDS),
            "-c", "copy",
            str(chunks_dir / "chunk_%03d.wav"),
        ]
    )
    return sorted(chunks_dir.glob("chunk_*.wav"))


def count_nonempty(paths: list[Path]) -> int:
    return sum(1 for path in paths if path.exists() and path.stat().st_size > 0)


def assemble_transcript(output_paths: list[Path], final_path: Path) -> None:
    final_path.parent.mkdir(parents=True, exist_ok=True)
    with final_path.open("w", encoding="utf-8") as handle:
        for path in output_paths:
            if path.exists() and path.stat().st_size > 0:
                handle.write(path.read_text(encoding="utf-8", errors="replace").strip())
                handle.write("\n\n")


def estimate_eta(started_at: float, completed: int, total: int) -> float | None:
    if completed <= 0 or completed >= total:
        return None
    elapsed = max(1.0, time.time() - started_at)
    per_unit = elapsed / completed
    return per_unit * (total - completed)


def maybe_emit_status(state: RunState, completed: int, total: int, failed: int) -> None:
    eta = estimate_eta(state.start_time, completed, total)
    interval = next_status_interval(eta)
    current = time.time()
    if state.last_status_time and current - state.last_status_time < interval:
        return
    state.last_status_time = current
    eta_text = format_duration(eta) if eta is not None else "unknown"
    state.log(f"progress: {completed}/{total} complete; failed={failed}; ETA={eta_text}")


def transcribe_chunks(
    provider: Provider,
    chunk_paths: list[Path],
    out_dir: Path,
    threads: int,
    workers: int,
    state: RunState,
) -> tuple[list[Path], list[dict]]:
    out_dir.mkdir(parents=True, exist_ok=True)
    output_paths = [out_dir / f"{chunk.stem}.txt" for chunk in chunk_paths]
    failures: list[dict] = []
    running: list[tuple[Path, Path, subprocess.Popen]] = []
    provider_env = build_whisper_env() if provider.name == "whisper.cpp" else None

    def launch(chunk_path: Path, output_base: Path) -> subprocess.Popen:
        logs_dir = out_dir / "logs"
        logs_dir.mkdir(parents=True, exist_ok=True)
        log_file = logs_dir / f"{output_base.name}.log"
        stdout_handle = log_file.open("w", encoding="utf-8")
        command = [
            str(WHISPER_BIN),
            "-t", str(threads),
            "-m", str(WHISPER_MODEL),
            "-f", str(chunk_path),
            "-otxt",
            "-of", str(output_base),
        ]
        process = subprocess.Popen(
            command,
            stdout=stdout_handle,
            stderr=subprocess.STDOUT,
            env=provider_env,
        )
        process._codex_log_handle = stdout_handle  # type: ignore[attr-defined]
        return process

    pending = list(zip(chunk_paths, [out_dir / chunk.stem for chunk in chunk_paths]))
    total = len(pending)
    while pending or running:
        while pending and len(running) < workers:
            chunk_path, output_base = pending.pop(0)
            output_txt = output_base.with_suffix(".txt")
            if output_txt.exists() and output_txt.stat().st_size > 0:
                state.log(f"skipping {chunk_path.name}; non-empty transcript already exists")
                maybe_emit_status(state, count_nonempty(output_paths), total, len(failures))
                continue
            state.log(f"starting {chunk_path.name}")
            process = launch(chunk_path, output_base)
            running.append((chunk_path, output_base, process))
        if not running:
            continue
        time.sleep(5)
        still_running = []
        for chunk_path, output_base, process in running:
            code = process.poll()
            if code is None:
                still_running.append((chunk_path, output_base, process))
                continue
            handle = getattr(process, "_codex_log_handle", None)
            if handle:
                handle.close()
            output_txt = output_base.with_suffix(".txt")
            if code == 0 and output_txt.exists() and output_txt.stat().st_size > 0:
                state.log(f"finished {chunk_path.name}")
            else:
                detail = f"exit={code}"
                if output_txt.exists() and output_txt.stat().st_size == 0:
                    detail = f"{detail}; empty output"
                failures.append({"chunk": chunk_path.name, "detail": detail})
                state.log(f"failed {chunk_path.name}; {detail}")
            maybe_emit_status(state, count_nonempty(output_paths), total, len(failures))
        running = still_running
    return output_paths, failures


def transcribe_single_file(provider: Provider, input_path: Path, out_dir: Path, threads: int, state: RunState) -> tuple[list[Path], list[dict]]:
    output_base = out_dir / "full"
    result = provider.transcribe(input_path, output_base, threads)
    if result.ok and result.output_path:
        state.log("finished full-audio transcription")
        return [result.output_path], []
    state.log(f"failed full-audio transcription; {result.detail}")
    return [output_base.with_suffix(".txt")], [{"chunk": input_path.name, "detail": result.detail}]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("input_path")
    parser.add_argument("--provider", default="whisper.cpp")
    parser.add_argument("--mode", choices=["interactive", "background", "auto"], default="auto")
    parser.add_argument("--run-root")
    parser.add_argument("--final-transcript")
    parser.add_argument("--threads", type=int, default=DEFAULT_THREADS)
    parser.add_argument("--workers", type=int, default=DEFAULT_WORKERS)
    parser.add_argument("--receipt-path")
    parser.add_argument("--detach", action="store_true")
    parser.add_argument("--no-detach", action="store_true")
    parser.add_argument("--detached-child", action="store_true")
    args = parser.parse_args()

    input_path = Path(args.input_path).expanduser().resolve()
    if not input_path.exists():
        print(json.dumps({"success": False, "error": f"Missing input file: {input_path}"}))
        return 1

    ensure_audio_input(input_path)
    provider = get_provider(args.provider)
    run_id = f"audio-transcription-{time.strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:8]}"
    run_root = Path(args.run_root).expanduser().resolve() if args.run_root else Path("/tmp") / run_id
    run_root.mkdir(parents=True, exist_ok=True)

    interactive = args.mode == "interactive" or (args.mode == "auto" and sys.stdin.isatty() and sys.stdout.isatty())
    background = args.mode == "background" or (args.mode == "auto" and not interactive)
    passthrough = [
        str(input_path),
        "--provider", args.provider,
        "--mode", "background",
        "--run-root", str(run_root),
        "--threads", str(args.threads),
        "--workers", str(args.workers),
    ]
    if args.final_transcript:
        passthrough.extend(["--final-transcript", args.final_transcript])
    if args.receipt_path:
        passthrough.extend(["--receipt-path", args.receipt_path])
    if interactive and not args.detached_child and not args.detach and not args.no_detach:
        if prompt_detach():
            detach_self(passthrough, run_root)
            return 0
    if background and not args.detached_child and not args.detach and not args.no_detach:
        detach_self(passthrough, run_root)
        return 0

    state = RunState(run_root, interactive=interactive and not background)
    if state.lock_path.exists():
        print(json.dumps({"success": False, "error": f"Lock exists: {state.lock_path}"}))
        return 1
    state.lock_path.write_text(str(os.getpid()) + "\n", encoding="utf-8")
    state.pid_path.write_text(str(os.getpid()) + "\n", encoding="utf-8")

    try:
        state.log(f"starting audio transcription; provider={provider.name}")
        duration_seconds = ffprobe_duration(input_path)
        chunking_required = duration_seconds > CHUNK_THRESHOLD_SECONDS
        estimated_rounds = math.ceil(duration_seconds / CHUNK_SECONDS) if chunking_required else 1
        estimated_runtime = None
        if chunking_required:
            estimated_runtime = (estimated_rounds / max(1, args.workers)) * (12 * 60)
        else:
            estimated_runtime = duration_seconds / 2 if duration_seconds else None
        state.log(
            "input duration="
            + format_duration(duration_seconds)
            + f"; chunking_required={'yes' if chunking_required else 'no'}"
            + (f"; rough_runtime_estimate={format_duration(estimated_runtime)}" if estimated_runtime else "")
        )

        normalized_path = run_root / "normalized.wav"
        if not normalized_path.exists():
            state.log("normalizing audio to 16 kHz mono WAV")
            normalize_audio(input_path, normalized_path)
        else:
            state.log("reusing existing normalized audio")

        out_dir = run_root / "out"
        final_transcript = Path(args.final_transcript).expanduser().resolve() if args.final_transcript else run_root / "transcript.txt"

        if chunking_required:
            chunks_dir = run_root / "chunks"
            state.log(f"splitting normalized audio into {CHUNK_SECONDS // 60}-minute chunks")
            chunk_paths = split_audio(normalized_path, chunks_dir)
            output_paths, failures = transcribe_chunks(provider, chunk_paths, out_dir, args.threads, args.workers, state)
        else:
            output_paths, failures = transcribe_single_file(provider, normalized_path, out_dir, args.threads, state)

        assemble_transcript(output_paths, final_transcript)
        completed = count_nonempty(output_paths)
        total = len(output_paths)
        success = final_transcript.exists() and final_transcript.stat().st_size > 0
        receipt = {
            "success": success,
            "provider": provider.name,
            "inputPath": str(input_path),
            "normalizedPath": str(normalized_path),
            "runRoot": str(run_root),
            "progressLog": str(state.progress_log),
            "pidPath": str(state.pid_path),
            "lockPath": str(state.lock_path),
            "transcriptPath": str(final_transcript),
            "durationSec": duration_seconds,
            "chunkingRequired": chunking_required,
            "chunkThresholdSec": CHUNK_THRESHOLD_SECONDS,
            "chunkSeconds": CHUNK_SECONDS,
            "completedChunks": completed,
            "totalChunks": total,
            "failedChunks": failures,
            "notes": state.notes,
        }
        state.write_receipt(receipt)
        if args.receipt_path:
            Path(args.receipt_path).expanduser().resolve().write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")
        state.log(f"assembled transcript at {final_transcript}; completed={completed}/{total}; failed={len(failures)}")
        if interactive and success:
            print(celebration(), flush=True)
        print(json.dumps(receipt, indent=2))
        return 0 if success else 1
    finally:
        try:
            state.lock_path.unlink(missing_ok=True)
            state.pid_path.unlink(missing_ok=True)
        except Exception:
            pass


if __name__ == "__main__":
    raise SystemExit(main())
