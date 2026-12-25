"""Persistent SQLite job queue and concurrent video compression worker manager."""

from __future__ import annotations

import asyncio
import json
import os
import shlex
import sqlite3
import subprocess
import threading
import time
import uuid
from collections import deque
from pathlib import Path
from typing import Any, Callable

from app.config import config
from app.handbrake import (
    build_ffmpeg_command,
    build_handbrake_command,
    compute_live_estimated_size,
    estimate_final_size_bytes,
    find_handbrake_cli,
    get_ffmpeg_runtime_env,
    parse_ffmpeg_progress_block,
    parse_handbrake_progress,
    resolve_engine,
)
from app.media import find_ffmpeg, probe_video, resolve_safe_path, to_relative_media_path
from app.models import EncodeOptions


def _format_cmd(cmd: list[str]) -> str:
    try:
        return shlex.join(cmd)
    except Exception:
        return " ".join(cmd)


class QueueManager:
    """Manages encoding jobs, SQLite persistence, worker threads, and live SSE broadcasts."""

    def __init__(self, db_path: Path | None = None) -> None:
        self.db_path: Path = db_path or config.db_path
        self._db_lock = threading.Lock()
        self._state_lock = threading.Lock()
        self._wakeup = threading.Event()
        self._stop_event = threading.Event()

        self._active_procs: dict[str, subprocess.Popen[bytes]] = {}
        self._cancelled_ids: set[str] = set()
        self._running_count: int = 0
        self._maintenance_pause: bool = False
        self._live_logs: dict[str, deque[str]] = {}
        self._on_idle_callback: Callable[[], None] | None = None

        self._subscribers_lock = threading.Lock()
        self._subscribers: set[tuple[asyncio.AbstractEventLoop, asyncio.Queue[dict[str, Any]]]] = set()

        self._init_db()
        self._recover_interrupted_jobs()

        self._dispatcher_thread = threading.Thread(
            target=self._dispatcher_loop,
            name="webbrake-dispatcher",
            daemon=True,
        )
        self._dispatcher_thread.start()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path), check_same_thread=False)
        conn.row_factory = sqlite3.Row
        return conn

    def _init_db(self) -> None:
        with self._db_lock:
            with self._connect() as conn:
                conn.execute(
                    """
                    CREATE TABLE IF NOT EXISTS jobs (
                        id TEXT PRIMARY KEY,
                        status TEXT NOT NULL,
                        input_path TEXT NOT NULL,
                        input_rel_path TEXT NOT NULL,
                        filename TEXT NOT NULL,
                        output_path TEXT NOT NULL,
                        engine TEXT NOT NULL,
                        options_json TEXT NOT NULL,
                        input_size INTEGER NOT NULL DEFAULT 0,
                        output_size INTEGER,
                        current_output_size INTEGER,
                        estimated_output_size INTEGER,
                        progress REAL NOT NULL DEFAULT 0.0,
                        fps REAL,
                        eta TEXT,
                        error TEXT,
                        note TEXT,
                        command TEXT,
                        log_tail TEXT,
                        skipped_larger INTEGER NOT NULL DEFAULT 0,
                        created_at REAL NOT NULL,
                        started_at REAL,
                        finished_at REAL
                    )
                    """
                )
                existing_cols = {
                    row["name"] for row in conn.execute("PRAGMA table_info(jobs)").fetchall()
                }
                if "current_output_size" not in existing_cols:
                    conn.execute("ALTER TABLE jobs ADD COLUMN current_output_size INTEGER")
                if "estimated_output_size" not in existing_cols:
                    conn.execute("ALTER TABLE jobs ADD COLUMN estimated_output_size INTEGER")
                conn.commit()

    def _recover_interrupted_jobs(self) -> None:
        now = time.time()
        with self._db_lock:
            with self._connect() as conn:
                conn.execute(
                    """
                    UPDATE jobs
                    SET status = 'failed',
                        error = 'Unterbrochen durch Server-Neustart',
                        finished_at = ?
                    WHERE status = 'running'
                    """,
                    (now,),
                )
                conn.commit()

    # ------------------------------------------------------------------
    # SSE Pub/Sub
    # ------------------------------------------------------------------
    def subscribe(self, loop: asyncio.AbstractEventLoop) -> asyncio.Queue[dict[str, Any]]:
        q: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=200)
        with self._subscribers_lock:
            self._subscribers.add((loop, q))
        return q

    def unsubscribe(self, loop: asyncio.AbstractEventLoop, q: asyncio.Queue[dict[str, Any]]) -> None:
        with self._subscribers_lock:
            self._subscribers.discard((loop, q))

    def _broadcast(self, event_type: str, payload: dict[str, Any]) -> None:
        message = {"type": event_type, "data": payload}
        with self._subscribers_lock:
            targets = list(self._subscribers)

        for loop, q in targets:
            if loop.is_closed():
                continue

            def _put(queue: asyncio.Queue[dict[str, Any]] = q, msg: dict[str, Any] = message) -> None:
                try:
                    if queue.full():
                        queue.get_nowait()
                    queue.put_nowait(msg)
                except asyncio.QueueFull:
                    pass

            try:
                loop.call_soon_threadsafe(_put)
            except RuntimeError:
                pass

    # ------------------------------------------------------------------
    # Output Path Resolution
    # ------------------------------------------------------------------
    def _compute_final_output_path(self, input_path: Path, options: EncodeOptions) -> Path:
        ext = f".{options.container}"
        if options.output_mode == "replace":
            return input_path.with_suffix(ext)

        suffix = options.filename_suffix.strip()
        if options.output_mode == "output_dir":
            base_out = Path(options.output_dir).expanduser().resolve() if options.output_dir else config.output_root
            try:
                rel_parent = input_path.resolve().relative_to(config.media_root.resolve()).parent
            except ValueError:
                rel_parent = Path()
            target_dir = base_out / rel_parent
            stem = f"{input_path.stem}{suffix}" if suffix else input_path.stem
            candidate = target_dir / f"{stem}{ext}"
        else:
            # alongside
            effective_suffix = suffix or "_compressed"
            candidate = input_path.parent / f"{input_path.stem}{effective_suffix}{ext}"

        if candidate.resolve() == input_path.resolve():
            candidate = candidate.with_name(f"{input_path.stem}_compressed{ext}")

        # Avoid clobbering an existing file unless replace mode is explicitly chosen
        counter = 1
        base_stem = candidate.stem
        while candidate.exists():
            candidate = candidate.with_name(f"{base_stem}_{counter}{ext}")
            counter += 1
        return candidate

    # ------------------------------------------------------------------
    # Public Job Operations
    # ------------------------------------------------------------------
    def create_jobs(self, file_paths: list[str], options: EncodeOptions) -> list[dict[str, Any]]:
        engine = resolve_engine(
            options.engine,
            encoder=options.video_encoder,
            use_handbrake_preset=options.use_handbrake_preset,
        )
        created: list[dict[str, Any]] = []

        for raw_path in file_paths:
            resolved = resolve_safe_path(raw_path)
            if not resolved.exists() or not resolved.is_file():
                raise FileNotFoundError(f"Datei nicht gefunden: {raw_path}")

            job_id = uuid.uuid4().hex[:12]
            final_output = self._compute_final_output_path(resolved, options)
            input_size = resolved.stat().st_size
            probe_meta = probe_video(resolved)
            est_size = estimate_final_size_bytes(input_size, options, probe_meta)
            now = time.time()

            job_record = {
                "id": job_id,
                "status": "queued",
                "input_path": str(resolved),
                "input_rel_path": to_relative_media_path(resolved),
                "filename": resolved.name,
                "output_path": str(final_output),
                "engine": engine,
                "options_json": options.model_dump_json(),
                "input_size": input_size,
                "output_size": None,
                "current_output_size": None,
                "estimated_output_size": est_size,
                "progress": 0.0,
                "fps": None,
                "eta": None,
                "error": None,
                "note": None,
                "command": None,
                "log_tail": "",
                "skipped_larger": 0,
                "created_at": now,
                "started_at": None,
                "finished_at": None,
            }

            with self._db_lock:
                with self._connect() as conn:
                    conn.execute(
                        """
                        INSERT INTO jobs (
                            id, status, input_path, input_rel_path, filename, output_path,
                            engine, options_json, input_size, output_size, current_output_size,
                            estimated_output_size, progress, fps, eta,
                            error, note, command, log_tail, skipped_larger, created_at, started_at, finished_at
                        ) VALUES (
                            :id, :status, :input_path, :input_rel_path, :filename, :output_path,
                            :engine, :options_json, :input_size, :output_size, :current_output_size,
                            :estimated_output_size, :progress, :fps, :eta,
                            :error, :note, :command, :log_tail, :skipped_larger, :created_at, :started_at, :finished_at
                        )
                        """,
                        job_record,
                    )
                    conn.commit()

            public_job = self._serialize_row(job_record)
            created.append(public_job)
            self._broadcast("job_update", public_job)

        self._wakeup.set()
        return created

    def list_jobs(self, limit: int = 200) -> list[dict[str, Any]]:
        with self._db_lock:
            with self._connect() as conn:
                rows = conn.execute(
                    """
                    SELECT * FROM jobs
                    ORDER BY
                        CASE status
                            WHEN 'running' THEN 0
                            WHEN 'queued' THEN 1
                            ELSE 2
                        END,
                        created_at DESC
                    LIMIT ?
                    """,
                    (limit,),
                ).fetchall()
        return [self._serialize_row(dict(r)) for r in rows]

    def get_job(self, job_id: str) -> dict[str, Any] | None:
        with self._db_lock:
            with self._connect() as conn:
                row = conn.execute("SELECT * FROM jobs WHERE id = ?", (job_id,)).fetchone()
        if not row:
            return None
        data = self._serialize_row(dict(row))
        with self._state_lock:
            if job_id in self._live_logs:
                data["log_tail"] = "\n".join(self._live_logs[job_id])
        return data

    def get_stats(self) -> dict[str, Any]:
        with self._db_lock:
            with self._connect() as conn:
                counts = conn.execute(
                    "SELECT status, COUNT(*) as cnt FROM jobs GROUP BY status"
                ).fetchall()
                savings = conn.execute(
                    """
                    SELECT
                        COUNT(*) as completed_count,
                        COALESCE(SUM(input_size), 0) as total_input,
                        COALESCE(SUM(COALESCE(output_size, input_size)), 0) as total_output
                    FROM jobs
                    WHERE status = 'completed' AND skipped_larger = 0 AND output_size IS NOT NULL
                    """
                ).fetchone()

        by_status = {row["status"]: row["cnt"] for row in counts}
        total_in = int(savings["total_input"] or 0)
        total_out = int(savings["total_output"] or 0)
        saved_bytes = max(0, total_in - total_out)
        saved_pct = round((saved_bytes / total_in) * 100.0, 1) if total_in > 0 else 0.0

        return {
            "running": by_status.get("running", 0),
            "queued": by_status.get("queued", 0),
            "completed": by_status.get("completed", 0),
            "failed": by_status.get("failed", 0),
            "cancelled": by_status.get("cancelled", 0),
            "total_input_bytes": total_in,
            "total_output_bytes": total_out,
            "saved_bytes": saved_bytes,
            "saved_percent": saved_pct,
        }

    def cancel_job(self, job_id: str) -> dict[str, Any] | None:
        job = self.get_job(job_id)
        if not job:
            return None

        if job["status"] == "queued":
            self._update_job(
                job_id,
                status="cancelled",
                finished_at=time.time(),
                note="Vom Benutzer abgebrochen",
            )
            return self.get_job(job_id)

        if job["status"] == "running":
            with self._state_lock:
                self._cancelled_ids.add(job_id)
                proc = self._active_procs.get(job_id)
            if proc and proc.poll() is None:
                try:
                    proc.terminate()
                except OSError:
                    pass
            return self.get_job(job_id)

        return job

    def retry_job(self, job_id: str) -> dict[str, Any] | None:
        job = self.get_job(job_id)
        if not job:
            return None
        if job["status"] in ("running", "queued"):
            return job

        est_size = None
        try:
            in_p = Path(job["input_path"])
            opts = EncodeOptions.model_validate(job.get("options") or {})
            meta = probe_video(in_p) if in_p.exists() else None
            est_size = estimate_final_size_bytes(int(job.get("input_size") or 0), opts, meta)
        except Exception:
            pass

        self._update_job(
            job_id,
            status="queued",
            progress=0.0,
            fps=None,
            eta=None,
            error=None,
            note=None,
            output_size=None,
            current_output_size=None,
            estimated_output_size=est_size,
            skipped_larger=0,
            started_at=None,
            finished_at=None,
            log_tail="",
        )
        self._wakeup.set()
        return self.get_job(job_id)

    def delete_job(self, job_id: str) -> bool:
        job = self.get_job(job_id)
        if not job:
            return False
        if job["status"] == "running":
            raise RuntimeError("Laufender Job kann nicht gelöscht werden. Bitte zuerst abbrechen.")

        with self._db_lock:
            with self._connect() as conn:
                conn.execute("DELETE FROM jobs WHERE id = ?", (job_id,))
                conn.commit()
        self._broadcast("job_deleted", {"id": job_id})
        return True

    def clear_finished(self) -> int:
        with self._db_lock:
            with self._connect() as conn:
                cur = conn.execute(
                    "DELETE FROM jobs WHERE status IN ('completed', 'failed', 'cancelled')"
                )
                deleted = cur.rowcount
                conn.commit()
        self._broadcast("queue_refresh", {})
        return deleted

    def notify_config_changed(self) -> None:
        self._wakeup.set()

    def set_on_idle_callback(self, callback: Callable[[], None] | None) -> None:
        self._on_idle_callback = callback

    def broadcast_event(self, event_type: str, payload: dict[str, Any]) -> None:
        self._broadcast(event_type, payload)

    def is_busy(self) -> bool:
        """Return True if any job is currently running or waiting in the queue."""
        with self._state_lock:
            if self._running_count > 0:
                return True
        with self._db_lock:
            with self._connect() as conn:
                row = conn.execute(
                    "SELECT COUNT(*) as cnt FROM jobs WHERE status IN ('running', 'queued')"
                ).fetchone()
                return int(row["cnt"] or 0) > 0

    def try_begin_maintenance(self) -> bool:
        """Atomically pause job dispatching when no jobs are running or queued."""
        with self._state_lock:
            if self._running_count > 0:
                return False
            with self._db_lock:
                with self._connect() as conn:
                    row = conn.execute(
                        "SELECT COUNT(*) as cnt FROM jobs WHERE status IN ('running', 'queued')"
                    ).fetchone()
                    if int(row["cnt"] or 0) > 0:
                        return False
            self._maintenance_pause = True
            return True

    def end_maintenance(self) -> None:
        with self._state_lock:
            self._maintenance_pause = False
        self._wakeup.set()

    def shutdown(self) -> None:
        self._stop_event.set()
        self._wakeup.set()
        with self._state_lock:
            procs = list(self._active_procs.values())
        for proc in procs:
            if proc.poll() is None:
                try:
                    proc.terminate()
                except OSError:
                    pass

    # ------------------------------------------------------------------
    # Internal Helpers & Workers
    # ------------------------------------------------------------------
    def _serialize_row(self, row: dict[str, Any]) -> dict[str, Any]:
        options = {}
        try:
            options = json.loads(row.get("options_json") or "{}")
        except json.JSONDecodeError:
            pass

        input_size = int(row.get("input_size") or 0)
        output_size = row.get("output_size")
        current_output_size = row.get("current_output_size")
        estimated_output_size = row.get("estimated_output_size")

        saved_bytes = None
        saved_percent = None
        if output_size is not None and input_size > 0:
            saved_bytes = input_size - int(output_size)
            saved_percent = round((saved_bytes / input_size) * 100.0, 1)

        estimated_saved_bytes = None
        estimated_saved_percent = None
        if estimated_output_size is not None and input_size > 0:
            estimated_saved_bytes = input_size - int(estimated_output_size)
            estimated_saved_percent = round((estimated_saved_bytes / input_size) * 100.0, 1)

        return {
            "id": row["id"],
            "status": row["status"],
            "input_path": row["input_path"],
            "input_rel_path": row["input_rel_path"],
            "filename": row["filename"],
            "output_path": row["output_path"],
            "engine": row["engine"],
            "options": options,
            "input_size": input_size,
            "output_size": output_size,
            "current_output_size": current_output_size,
            "estimated_output_size": estimated_output_size,
            "saved_bytes": saved_bytes,
            "saved_percent": saved_percent,
            "estimated_saved_bytes": estimated_saved_bytes,
            "estimated_saved_percent": estimated_saved_percent,
            "progress": round(float(row.get("progress") or 0.0), 2),
            "fps": row.get("fps"),
            "eta": row.get("eta"),
            "error": row.get("error"),
            "note": row.get("note"),
            "command": row.get("command"),
            "log_tail": row.get("log_tail") or "",
            "skipped_larger": bool(row.get("skipped_larger")),
            "created_at": row.get("created_at"),
            "started_at": row.get("started_at"),
            "finished_at": row.get("finished_at"),
        }

    def _update_job(self, job_id: str, *, broadcast: bool = True, **fields: Any) -> None:
        if not fields:
            return
        columns = ", ".join(f"{k} = ?" for k in fields.keys())
        values = list(fields.values()) + [job_id]
        with self._db_lock:
            with self._connect() as conn:
                conn.execute(f"UPDATE jobs SET {columns} WHERE id = ?", values)
                conn.commit()
        if broadcast:
            updated = self.get_job(job_id)
            if updated:
                self._broadcast("job_update", updated)

    def _claim_next_queued_job(self) -> dict[str, Any] | None:
        with self._db_lock:
            with self._connect() as conn:
                row = conn.execute(
                    "SELECT * FROM jobs WHERE status = 'queued' ORDER BY created_at ASC LIMIT 1"
                ).fetchone()
                if not row:
                    return None
                job_id = row["id"]
                conn.execute(
                    "UPDATE jobs SET status = 'running', started_at = ?, progress = 0.0 WHERE id = ?",
                    (time.time(), job_id),
                )
                conn.commit()
                updated = conn.execute("SELECT * FROM jobs WHERE id = ?", (job_id,)).fetchone()
                return dict(updated) if updated else None

    def _dispatcher_loop(self) -> None:
        while not self._stop_event.is_set():
            started_any = False
            while not self._stop_event.is_set():
                with self._state_lock:
                    can_start = (not self._maintenance_pause) and (
                        self._running_count < config.max_concurrent_jobs
                    )
                if not can_start:
                    break
                job_row = self._claim_next_queued_job()
                if not job_row:
                    break
                with self._state_lock:
                    self._running_count += 1
                started_any = True
                worker = threading.Thread(
                    target=self._run_job_safe,
                    args=(job_row,),
                    name=f"webbrake-job-{job_row['id']}",
                    daemon=True,
                )
                worker.start()

            if not started_any:
                self._wakeup.wait(timeout=1.5)
                self._wakeup.clear()

    def _run_job_safe(self, job_row: dict[str, Any]) -> None:
        job_id = job_row["id"]
        try:
            self._execute_job(job_row)
        except Exception as exc:
            self._update_job(
                job_id,
                status="failed",
                error=str(exc),
                finished_at=time.time(),
            )
        finally:
            with self._state_lock:
                self._running_count = max(0, self._running_count - 1)
                now_zero_running = self._running_count == 0
                self._active_procs.pop(job_id, None)
                self._cancelled_ids.discard(job_id)
                self._live_logs.pop(job_id, None)
            self._wakeup.set()
            if now_zero_running and self._on_idle_callback and not self.is_busy():
                try:
                    self._on_idle_callback()
                except Exception:
                    pass

    def _execute_job(self, job_row: dict[str, Any]) -> None:
        job_id = job_row["id"]
        input_path = Path(job_row["input_path"])
        final_output = Path(job_row["output_path"])
        options = EncodeOptions.model_validate_json(job_row["options_json"])

        if not input_path.exists():
            raise FileNotFoundError(f"Quelldatei existiert nicht mehr: {input_path}")

        final_output.parent.mkdir(parents=True, exist_ok=True)
        temp_output = final_output.parent / f".webbrake_tmp_{job_id}.{options.container}"

        meta = probe_video(input_path)
        duration_sec = meta.get("duration")
        input_size = int(job_row.get("input_size") or input_path.stat().st_size)
        pre_estimate = job_row.get("estimated_output_size")
        if pre_estimate is None:
            pre_estimate = estimate_final_size_bytes(input_size, options, meta)

        engine = resolve_engine(
            options.engine,
            encoder=options.video_encoder,
            use_handbrake_preset=options.use_handbrake_preset,
        )
        proc_env = None
        if engine == "handbrake":
            hb_bin = find_handbrake_cli()
            if not hb_bin:
                raise RuntimeError("HandBrakeCLI nicht verfügbar")
            cmd = build_handbrake_command(input_path, temp_output, options, hb_bin, probe_meta=meta)
        else:
            ff_bin = find_ffmpeg()
            if not ff_bin:
                raise RuntimeError("FFmpeg nicht verfügbar")
            env_overrides, preflight_err = get_ffmpeg_runtime_env(options)
            if preflight_err:
                raise RuntimeError(preflight_err)
            if env_overrides:
                proc_env = os.environ.copy()
                proc_env.update(env_overrides)
            cmd = build_ffmpeg_command(input_path, temp_output, options, ff_bin, probe_meta=meta)

        log_buffer: deque[str] = deque(maxlen=150)
        with self._state_lock:
            self._live_logs[job_id] = log_buffer

        self._update_job(
            job_id,
            engine=engine,
            command=_format_cmd(cmd),
            progress=0.0,
            current_output_size=0,
            estimated_output_size=pre_estimate,
            fps=None,
            eta=None,
            error=None,
            note="Starte Kodierung...",
        )

        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            bufsize=0,
            env=proc_env,
        )
        with self._state_lock:
            self._active_procs[job_id] = proc

        # Drain stderr concurrently so the pipe never blocks
        stderr_lines: deque[str] = deque(maxlen=120)

        def _drain_stderr() -> None:
            if not proc.stderr:
                return
            for raw_line in iter(proc.stderr.readline, b""):
                text = raw_line.decode("utf-8", errors="replace").strip()
                if text:
                    stderr_lines.append(text)
                    log_buffer.append(text)

        stderr_thread = threading.Thread(target=_drain_stderr, daemon=True)
        stderr_thread.start()

        last_emit = 0.0
        ffmpeg_block: dict[str, str] = {}
        smoothed_est: float | None = float(pre_estimate) if pre_estimate else None

        def _measure_live_sizes(parsed_info: dict[str, Any]) -> tuple[int, int | None]:
            nonlocal smoothed_est
            disk_bytes = 0
            try:
                if temp_output.exists():
                    disk_bytes = temp_output.stat().st_size
            except OSError:
                pass
            ff_bytes = parsed_info.get("total_size") or 0
            cur_bytes = max(disk_bytes, int(ff_bytes))
            est = compute_live_estimated_size(
                cur_bytes,
                float(parsed_info.get("percent") or 0.0),
                pre_estimate,
                is_final_pass=bool(parsed_info.get("is_final_pass", True)),
                prev_estimate=smoothed_est,
            )
            if est is not None:
                smoothed_est = float(est)
            return cur_bytes, est

        try:
            if proc.stdout:
                buf = ""
                while True:
                    chunk = proc.stdout.read(512)
                    if not chunk:
                        break
                    buf += chunk.decode("utf-8", errors="replace")
                    while "\r" in buf or "\n" in buf:
                        idx_r = buf.find("\r")
                        idx_n = buf.find("\n")
                        indices = [i for i in (idx_r, idx_n) if i != -1]
                        cut = min(indices)
                        line = buf[:cut].strip()
                        buf = buf[cut + 1 :]
                        if not line:
                            continue

                        if engine == "handbrake":
                            parsed = parse_handbrake_progress(line)
                            if parsed:
                                now = time.time()
                                if now - last_emit >= 0.45:
                                    last_emit = now
                                    cur_bytes, est_bytes = _measure_live_sizes(parsed)
                                    self._update_job(
                                        job_id,
                                        progress=parsed["percent"],
                                        current_output_size=cur_bytes,
                                        estimated_output_size=est_bytes,
                                        fps=parsed.get("fps"),
                                        eta=parsed.get("eta"),
                                        note=f"HandBrakeCLI ({parsed.get('task', '1 of 1')})",
                                    )
                            else:
                                log_buffer.append(line)
                        else:
                            if "=" in line:
                                k, v = line.split("=", 1)
                                k = k.strip()
                                v = v.strip()
                                ffmpeg_block[k] = v
                                if k == "progress":
                                    parsed = parse_ffmpeg_progress_block(ffmpeg_block, duration_sec)
                                    now = time.time()
                                    if parsed and (now - last_emit >= 0.45 or v == "end"):
                                        last_emit = now
                                        cur_bytes, est_bytes = _measure_live_sizes(parsed)
                                        self._update_job(
                                            job_id,
                                            progress=parsed["percent"],
                                            current_output_size=cur_bytes,
                                            estimated_output_size=est_bytes,
                                            fps=parsed.get("fps"),
                                            eta=parsed.get("eta"),
                                            note="FFmpeg Kodierung",
                                        )
                                    ffmpeg_block.clear()
                            else:
                                log_buffer.append(line)

            retcode = proc.wait()
            stderr_thread.join(timeout=2.0)
        finally:
            if proc.poll() is None:
                try:
                    proc.kill()
                    proc.wait(timeout=3)
                except OSError:
                    pass
            for pipe in (proc.stdout, proc.stderr):
                if pipe:
                    try:
                        pipe.close()
                    except OSError:
                        pass

        log_tail = "\n".join(log_buffer)

        # Check cancellation
        with self._state_lock:
            was_cancelled = job_id in self._cancelled_ids

        if was_cancelled:
            self._safe_unlink(temp_output)
            self._update_job(
                job_id,
                status="cancelled",
                current_output_size=None,
                eta=None,
                fps=None,
                note="Vom Benutzer abgebrochen",
                log_tail=log_tail,
                finished_at=time.time(),
            )
            return

        if retcode != 0 or not temp_output.exists() or temp_output.stat().st_size == 0:
            self._safe_unlink(temp_output)
            err_tail = "\n".join(list(stderr_lines)[-15:]) or f"Prozess beendet mit Exit-Code {retcode}"
            self._update_job(
                job_id,
                status="failed",
                current_output_size=None,
                error=err_tail,
                eta=None,
                fps=None,
                log_tail=log_tail,
                finished_at=time.time(),
            )
            return

        out_size = temp_output.stat().st_size

        # Skip if compressed file is larger than original
        if options.skip_if_larger and input_size > 0 and out_size >= input_size:
            self._safe_unlink(temp_output)
            self._update_job(
                job_id,
                status="completed",
                progress=100.0,
                fps=None,
                eta=None,
                output_size=input_size,
                current_output_size=out_size,
                estimated_output_size=out_size,
                skipped_larger=1,
                note="Übersprungen: Ergebnis war größer als Original (Original behalten)",
                log_tail=log_tail,
                finished_at=time.time(),
            )
            return

        # Capture original timestamps before potential replace
        orig_stat = input_path.stat()

        # Commit temporary output to final destination
        if options.output_mode == "replace":
            os.replace(temp_output, final_output)
            if final_output.resolve() != input_path.resolve() and input_path.exists():
                self._safe_unlink(input_path)
        else:
            os.replace(temp_output, final_output)

        if options.preserve_timestamps:
            try:
                os.utime(final_output, (orig_stat.st_atime, orig_stat.st_mtime))
            except OSError:
                pass

        self._update_job(
            job_id,
            status="completed",
            progress=100.0,
            fps=None,
            eta=None,
            output_size=out_size,
            current_output_size=out_size,
            estimated_output_size=out_size,
            output_path=str(final_output),
            note="Erfolgreich komprimiert",
            log_tail=log_tail,
            finished_at=time.time(),
        )

    @staticmethod
    def _safe_unlink(path: Path) -> None:
        try:
            if path.exists():
                path.unlink()
        except OSError:
            pass
