"""FastAPI application entrypoint for WebBrake."""

from __future__ import annotations

import asyncio
import json
import platform
import shlex
import subprocess
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, AsyncGenerator

from fastapi import FastAPI, HTTPException, Query, Response
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles

from app.config import BASE_DIR, config
from app.handbrake import (
    QUICK_PROFILES,
    build_ffmpeg_command,
    build_handbrake_command,
    clear_gpu_probe_caches,
    estimate_final_size_bytes,
    find_handbrake_cli,
    get_engine_capabilities,
    list_handbrake_presets,
    resolve_engine,
)
from app.media import (
    delete_media_paths,
    find_ffmpeg,
    get_or_create_thumbnail,
    get_system_hardware,
    list_directory,
    probe_video,
    probe_videos_batch,
    resolve_safe_path,
    scan_folder_videos,
)
from app.models import (
    ApplyUpdateRequest,
    BatchProbeRequest,
    CommandPreviewRequest,
    CreateJobsRequest,
    DeleteFilesRequest,
    ScanFolderRequest,
    SettingsUpdateRequest,
)
from app.queue_manager import QueueManager
from app.updater import AutoUpdateManager, apply_update, get_update_status

queue_manager = QueueManager()
auto_updater = AutoUpdateManager(
    try_acquire_idle_fn=queue_manager.try_begin_maintenance,
    release_idle_fn=queue_manager.end_maintenance,
    is_busy_fn=queue_manager.is_busy,
    broadcast_fn=queue_manager.broadcast_event,
)
queue_manager.set_on_idle_callback(auto_updater.notify_queue_idle)


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncGenerator[None, None]:
    auto_updater.start(initial_delay_sec=12.0)
    yield
    auto_updater.stop()
    queue_manager.shutdown()


app = FastAPI(
    title="WebBrake",
    description="HandBrake Web UI für serverseitige Videokompression",
    version="1.0.0",
    lifespan=lifespan,
)

STATIC_DIR = BASE_DIR / "static"
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


@app.get("/", include_in_schema=False)
async def serve_index() -> FileResponse:
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/api/system")
async def api_system() -> dict[str, Any]:
    return {
        "engines": get_engine_capabilities(),
        "hardware": get_system_hardware(),
        "settings": config.to_dict(),
        "stats": queue_manager.get_stats(),
    }


@app.get("/api/presets")
async def api_presets() -> dict[str, Any]:
    hb_presets = await asyncio.to_thread(list_handbrake_presets)
    return {
        "quick_profiles": QUICK_PROFILES,
        "handbrake_presets": hb_presets,
    }


@app.post("/api/command-preview")
async def api_command_preview(payload: CommandPreviewRequest) -> dict[str, Any]:
    raw_sample = payload.sample_file or "beispiel.mkv"
    sample_in = Path(raw_sample)
    probe_meta: dict[str, Any] | None = None
    estimated_size: int | None = None
    try:
        resolved_sample = resolve_safe_path(raw_sample)
        if resolved_sample.exists() and resolved_sample.is_file():
            sample_in = resolved_sample
            probe_meta = await asyncio.to_thread(probe_video, resolved_sample)
            estimated_size = estimate_final_size_bytes(
                resolved_sample.stat().st_size, payload.options, probe_meta
            )
    except PermissionError:
        pass

    suffix = payload.options.filename_suffix.strip() or "_compressed"
    sample_out = sample_in.with_name(f"{sample_in.stem}{suffix}.{payload.options.container}")
    try:
        engine = resolve_engine(
            payload.options.engine,
            encoder=payload.options.video_encoder,
            use_handbrake_preset=payload.options.use_handbrake_preset,
        )
    except RuntimeError:
        engine = "handbrake"

    if engine == "handbrake":
        hb_bin = find_handbrake_cli() or "HandBrakeCLI"
        cmd = build_handbrake_command(
            sample_in,
            sample_out,
            payload.options,
            hb_bin,
            validate_external_files=False,
            probe_meta=probe_meta,
        )
    else:
        ff_bin = find_ffmpeg() or "ffmpeg"
        cmd = build_ffmpeg_command(
            sample_in,
            sample_out,
            payload.options,
            ff_bin,
            validate_external_files=False,
            probe_meta=probe_meta,
        )

    return {
        "engine": engine,
        "command": shlex.join(cmd),
        "args": cmd,
        "estimated_output_size": estimated_size,
    }


@app.get("/api/files")
async def api_list_files(
    path: str = Query(default="", description="Relativer Pfad innerhalb von MEDIA_ROOT"),
    videos_only: bool = Query(default=True),
) -> dict[str, Any]:
    try:
        return await asyncio.to_thread(list_directory, path, videos_only=videos_only)
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except (FileNotFoundError, NotADirectoryError) as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@app.post("/api/files/scan")
async def api_scan_folder(payload: ScanFolderRequest) -> dict[str, Any]:
    try:
        files = await asyncio.to_thread(
            scan_folder_videos, payload.path, recursive=payload.recursive
        )
        return {"files": files, "count": len(files)}
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@app.post("/api/files/delete")
async def api_delete_files(payload: DeleteFilesRequest) -> dict[str, Any]:
    protected: set[Path] = set()
    for job in queue_manager.list_jobs(limit=200):
        if job.get("status") == "running":
            if job.get("input_path"):
                protected.add(Path(job["input_path"]))
            if job.get("output_path"):
                protected.add(Path(job["output_path"]))
    try:
        return await asyncio.to_thread(
            delete_media_paths,
            payload.paths,
            recursive=payload.recursive,
            protected_paths=protected,
        )
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc


@app.get("/api/probe")
async def api_probe(path: str = Query(...)) -> dict[str, Any]:
    try:
        resolved = resolve_safe_path(path)
        if not resolved.exists() or not resolved.is_file():
            raise FileNotFoundError(f"Datei nicht gefunden: {path}")
        return await asyncio.to_thread(probe_video, resolved)
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@app.post("/api/probe/batch")
async def api_probe_batch(payload: BatchProbeRequest) -> dict[str, Any]:
    items = await asyncio.to_thread(probe_videos_batch, payload.paths)
    return {"items": items}


@app.get("/api/thumbnail")
async def api_thumbnail(path: str = Query(...)) -> Response:
    try:
        resolved = resolve_safe_path(path)
        if not resolved.exists() or not resolved.is_file():
            return Response(status_code=404)
        thumb = await asyncio.to_thread(get_or_create_thumbnail, resolved)
        if not thumb or not thumb.exists():
            return Response(status_code=204)
        return FileResponse(thumb, media_type="image/jpeg")
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc


@app.get("/api/jobs")
async def api_list_jobs(limit: int = Query(default=200, ge=1, le=1000)) -> dict[str, Any]:
    return {
        "jobs": queue_manager.list_jobs(limit=limit),
        "stats": queue_manager.get_stats(),
    }


@app.post("/api/jobs", status_code=201)
async def api_create_jobs(payload: CreateJobsRequest) -> dict[str, Any]:
    try:
        created = queue_manager.create_jobs(payload.files, payload.options)
        return {"created": created, "count": len(created)}
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/jobs/{job_id}")
async def api_get_job(job_id: str) -> dict[str, Any]:
    job = queue_manager.get_job(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Job nicht gefunden")
    return job


@app.post("/api/jobs/{job_id}/cancel")
async def api_cancel_job(job_id: str) -> dict[str, Any]:
    job = queue_manager.cancel_job(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Job nicht gefunden")
    return job


@app.post("/api/jobs/{job_id}/retry")
async def api_retry_job(job_id: str) -> dict[str, Any]:
    job = queue_manager.retry_job(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Job nicht gefunden")
    return job


@app.delete("/api/jobs/{job_id}")
async def api_delete_job(job_id: str) -> dict[str, Any]:
    try:
        deleted = queue_manager.delete_job(job_id)
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    if not deleted:
        raise HTTPException(status_code=404, detail="Job nicht gefunden")
    return {"deleted": True, "id": job_id}


@app.delete("/api/jobs")
async def api_clear_finished() -> dict[str, Any]:
    count = queue_manager.clear_finished()
    return {"cleared": count}


@app.get("/api/settings")
async def api_get_settings() -> dict[str, Any]:
    return config.to_dict()


@app.put("/api/settings")
async def api_update_settings(payload: SettingsUpdateRequest) -> dict[str, Any]:
    try:
        updated = config.save_settings(
            media_root=payload.media_root,
            output_root=payload.output_root,
            max_concurrent_jobs=payload.max_concurrent_jobs,
            default_engine=payload.default_engine,
            auto_update_enabled=payload.auto_update_enabled,
            auto_update_interval_minutes=payload.auto_update_interval_minutes,
        )
        queue_manager.notify_config_changed()
        if payload.auto_update_enabled is not None or payload.auto_update_interval_minutes is not None:
            auto_updater.notify_settings_changed()
        return updated
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/update/status")
async def api_update_status(fetch: bool = Query(default=False)) -> dict[str, Any]:
    status = await asyncio.to_thread(get_update_status, fetch=fetch)
    if fetch:
        auto_updater.last_checked_at = time.time()
    stats = queue_manager.get_stats()
    status["running_jobs"] = stats.get("running", 0)
    status["queued_jobs"] = stats.get("queued", 0)
    status["auto_update"] = auto_updater.get_state_dict()
    return status


@app.post("/api/update/apply")
async def api_apply_update(payload: ApplyUpdateRequest = ApplyUpdateRequest()) -> dict[str, Any]:
    stats = queue_manager.get_stats()
    if stats.get("running", 0) > 0 and not payload.force:
        raise HTTPException(
            status_code=409,
            detail="Es laufen aktuell noch Kodierungen. Bitte warte bis diese fertig sind oder bestätige den erzwungenen Neustart.",
        )
    try:
        return await asyncio.to_thread(apply_update, trigger_restart=True, source="manual")
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/gpu/setup")
async def api_gpu_setup() -> dict[str, Any]:
    """Install non-free Intel VAAPI/QSV shader drivers in Debian/Ubuntu LXC and verify encoding."""
    if platform.system() != "Linux":
        raise HTTPException(status_code=400, detail="Intel LXC GPU-Setup ist nur unter Linux verfügbar.")
    script_path = BASE_DIR / "setup-intel-gpu.sh"
    if not script_path.exists():
        raise HTTPException(status_code=404, detail="setup-intel-gpu.sh nicht gefunden.")

    def _run_setup() -> dict[str, Any]:
        proc = subprocess.run(
            ["bash", str(script_path)],
            cwd=str(BASE_DIR),
            capture_output=True,
            text=True,
            timeout=180,
            check=False,
        )
        clear_gpu_probe_caches()
        output = ((proc.stdout or "") + "\n" + (proc.stderr or "")).strip()
        return {
            "ok": proc.returncode == 0,
            "returncode": proc.returncode,
            "output": output,
            "hardware": get_system_hardware(),
            "engines": get_engine_capabilities(),
        }

    return await asyncio.to_thread(_run_setup)


@app.get("/api/events")
async def api_events() -> StreamingResponse:
    """Server-Sent Events stream pushing live encoding progress and queue changes."""
    loop = asyncio.get_running_loop()
    q = queue_manager.subscribe(loop)

    async def event_generator() -> AsyncGenerator[str, None]:
        try:
            yield f"data: {json.dumps({'type': 'connected', 'data': queue_manager.get_stats()})}\n\n"
            while True:
                try:
                    msg = await asyncio.wait_for(q.get(), timeout=20.0)
                    yield f"data: {json.dumps(msg, ensure_ascii=False)}\n\n"
                except asyncio.TimeoutError:
                    yield ": keepalive\n\n"
        except asyncio.CancelledError:
            pass
        finally:
            queue_manager.unsubscribe(loop, q)

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("app.main:app", host=config.host, port=config.port, reload=False)
