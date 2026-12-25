"""Server filesystem browser, path safety, ffprobe inspection, and thumbnail generation."""

from __future__ import annotations

import hashlib
import json
import os
import platform
import shutil
import subprocess
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

from app.config import config

VIDEO_EXTENSIONS: frozenset[str] = frozenset(
    {
        ".mp4",
        ".mkv",
        ".avi",
        ".mov",
        ".wmv",
        ".flv",
        ".webm",
        ".m4v",
        ".mpg",
        ".mpeg",
        ".ts",
        ".m2ts",
        ".vob",
        ".3gp",
        ".ogv",
    }
)

_PROBE_CACHE_LOCK = threading.Lock()
_PROBE_CACHE: dict[tuple[str, int, int], dict[str, Any]] = {}
_PROBE_CACHE_MAX = 2000


def is_video_file(path: Path) -> bool:
    """Return True if path has a recognized video extension."""
    return path.suffix.lower() in VIDEO_EXTENSIONS


def resolve_safe_path(user_path: str | None = None, *, base: Path | None = None) -> Path:
    """Resolve a user-supplied path safely within the configured media_root."""
    root = (base or config.media_root).resolve()
    if not user_path or user_path.strip() in ("", ".", "/"):
        return root

    raw = user_path.strip()
    candidate = Path(raw)
    if candidate.is_absolute():
        resolved = candidate.resolve()
    else:
        # Strip leading slashes so relative subpaths resolve cleanly under root
        cleaned = raw.lstrip("/\\")
        resolved = (root / cleaned).resolve()

    try:
        resolved.relative_to(root)
    except ValueError as exc:
        raise PermissionError(
            f"Zugriff verweigert: Pfad liegt außerhalb von MEDIA_ROOT ({root})"
        ) from exc

    return resolved


def to_relative_media_path(path: Path) -> str:
    """Return a forward-slash path relative to config.media_root."""
    root = config.media_root.resolve()
    resolved = path.resolve()
    rel = resolved.relative_to(root)
    rel_str = rel.as_posix()
    return "" if rel_str == "." else rel_str


def list_directory(rel_path: str = "", *, videos_only: bool = True) -> dict[str, Any]:
    """List folders and files inside a directory under MEDIA_ROOT."""
    target = resolve_safe_path(rel_path)
    if not target.exists():
        raise FileNotFoundError(f"Ordner nicht gefunden: {rel_path}")
    if not target.is_dir():
        raise NotADirectoryError(f"Kein Verzeichnis: {rel_path}")

    root = config.media_root.resolve()
    entries_dirs: list[dict[str, Any]] = []
    entries_files: list[dict[str, Any]] = []

    try:
        items = list(target.iterdir())
    except PermissionError as exc:
        raise PermissionError(f"Keine Leserechte für {target}") from exc

    for item in items:
        if item.name.startswith("."):
            continue
        try:
            # Skip symlinks that escape media_root
            resolved_item = item.resolve()
            resolved_item.relative_to(root)
            stat = item.stat()
        except (OSError, ValueError):
            continue

        item_rel = to_relative_media_path(resolved_item)
        if item.is_dir():
            entries_dirs.append(
                {
                    "name": item.name,
                    "path": item_rel,
                    "is_dir": True,
                    "size": 0,
                    "mtime": stat.st_mtime,
                    "is_video": False,
                }
            )
        elif item.is_file():
            video = is_video_file(item)
            if videos_only and not video:
                continue
            entries_files.append(
                {
                    "name": item.name,
                    "path": item_rel,
                    "is_dir": False,
                    "size": stat.st_size,
                    "mtime": stat.st_mtime,
                    "is_video": video,
                    "extension": item.suffix.lower().lstrip("."),
                }
            )

    entries_dirs.sort(key=lambda x: x["name"].lower())
    entries_files.sort(key=lambda x: x["name"].lower())

    current_rel = to_relative_media_path(target)
    breadcrumbs: list[dict[str, str]] = [{"name": root.name or str(root), "path": ""}]
    if current_rel:
        acc: list[str] = []
        for part in current_rel.split("/"):
            acc.append(part)
            breadcrumbs.append({"name": part, "path": "/".join(acc)})

    parent_rel = None
    if target != root:
        parent_rel = to_relative_media_path(target.parent)

    return {
        "media_root": str(root),
        "current_path": current_rel,
        "parent_path": parent_rel,
        "breadcrumbs": breadcrumbs,
        "items": entries_dirs + entries_files,
        "video_count": sum(1 for f in entries_files if f["is_video"]),
        "total_video_bytes": sum(f["size"] for f in entries_files if f["is_video"]),
    }


def scan_folder_videos(rel_path: str = "", *, recursive: bool = True, limit: int = 500) -> list[dict[str, Any]]:
    """Collect all video files inside a folder (optionally recursively)."""
    target = resolve_safe_path(rel_path)
    if not target.exists() or not target.is_dir():
        raise FileNotFoundError(f"Ordner nicht gefunden: {rel_path}")

    root = config.media_root.resolve()
    results: list[dict[str, Any]] = []

    iterator = target.rglob("*") if recursive else target.iterdir()
    for item in iterator:
        if len(results) >= limit:
            break
        if item.name.startswith(".") or not item.is_file() or not is_video_file(item):
            continue
        try:
            resolved = item.resolve()
            resolved.relative_to(root)
            stat = item.stat()
        except (OSError, ValueError):
            continue
        results.append(
            {
                "name": item.name,
                "path": to_relative_media_path(resolved),
                "size": stat.st_size,
                "mtime": stat.st_mtime,
                "extension": item.suffix.lower().lstrip("."),
            }
        )

    results.sort(key=lambda x: x["path"].lower())
    return results


def _path_size_bytes(path: Path) -> int:
    if path.is_file():
        try:
            return path.stat().st_size
        except OSError:
            return 0
    total = 0
    if path.is_dir():
        for child in path.rglob("*"):
            if child.is_file():
                try:
                    total += child.stat().st_size
                except OSError:
                    pass
    return total


def delete_media_paths(
    rel_paths: list[str],
    *,
    recursive: bool = False,
    protected_paths: set[Path] | None = None,
) -> dict[str, Any]:
    """Safely delete files or folders strictly inside MEDIA_ROOT."""
    root = config.media_root.resolve()
    protected = {p.resolve() for p in (protected_paths or set())}

    deleted: list[str] = []
    errors: list[dict[str, str]] = []
    freed_bytes = 0

    for raw in rel_paths:
        resolved = resolve_safe_path(raw)
        if resolved == root:
            raise PermissionError("MEDIA_ROOT selbst kann nicht gelöscht werden.")
        if not resolved.exists():
            errors.append({"path": raw, "error": "Datei oder Ordner existiert nicht mehr"})
            continue

        # Block deleting files currently used by active encoding jobs
        for prot in protected:
            if resolved == prot or (resolved.is_dir() and prot.is_relative_to(resolved)):
                errors.append({"path": raw, "error": "Wird aktuell von einem laufenden Job verwendet"})
                break
        else:
            size_before = _path_size_bytes(resolved)
            try:
                if resolved.is_dir():
                    if recursive:
                        shutil.rmtree(resolved)
                    else:
                        resolved.rmdir()
                else:
                    resolved.unlink()
                deleted.append(to_relative_media_path(resolved) or raw)
                freed_bytes += size_before
            except OSError as exc:
                errors.append({"path": raw, "error": str(exc)})

    return {
        "deleted": deleted,
        "deleted_count": len(deleted),
        "freed_bytes": freed_bytes,
        "errors": errors,
    }


def find_ffprobe() -> str | None:
    if config.ffprobe_bin and Path(config.ffprobe_bin).exists():
        return config.ffprobe_bin
    found = shutil.which("ffprobe")
    if found:
        return found
    ffmpeg = find_ffmpeg()
    if ffmpeg:
        sibling = Path(ffmpeg).with_name("ffprobe.exe" if platform.system() == "Windows" else "ffprobe")
        if sibling.exists():
            return str(sibling)
    return None


def find_ffmpeg() -> str | None:
    if config.ffmpeg_bin and Path(config.ffmpeg_bin).exists():
        return config.ffmpeg_bin
    return shutil.which("ffmpeg")


def _parse_fps(rate_str: str | None) -> float | None:
    if not rate_str or rate_str in ("0/0", "N/A"):
        return None
    if "/" in rate_str:
        num, den = rate_str.split("/", 1)
        try:
            den_f = float(den)
            if den_f > 0:
                return round(float(num) / den_f, 2)
        except ValueError:
            return None
    try:
        return round(float(rate_str), 2)
    except ValueError:
        return None


def _extract_mkv_tag_int(tags: dict[str, Any], key_prefix: str) -> int | None:
    """Extract integer stream statistics from Matroska tags (e.g. BPS, NUMBER_OF_BYTES)."""
    for k, v in tags.items():
        k_up = str(k).upper()
        if k_up == key_prefix or k_up.startswith(f"{key_prefix}-"):
            try:
                val = int(str(v).strip())
                if val > 0:
                    return val
            except ValueError:
                pass
    return None


def probe_video(path: Path) -> dict[str, Any]:
    """Extract video metadata with ffprobe, cached by file path, mtime, and size."""
    resolved = path.resolve()
    stat = resolved.stat()
    cache_key = (str(resolved), stat.st_mtime_ns, stat.st_size)

    with _PROBE_CACHE_LOCK:
        cached = _PROBE_CACHE.get(cache_key)
        if cached is not None:
            return cached

    info: dict[str, Any] = {
        "name": resolved.name,
        "extension": resolved.suffix.lower().lstrip("."),
        "size": stat.st_size,
        "duration": None,
        "bitrate": None,
        "video_bitrate": None,
        "width": None,
        "height": None,
        "aspect_ratio": None,
        "pix_fmt": None,
        "video_codec": None,
        "fps": None,
        "chapter_count": 0,
        "audio_tracks": [],
        "subtitle_tracks": [],
        "format_name": resolved.suffix.lower().lstrip("."),
    }

    ffprobe = find_ffprobe()
    if not ffprobe:
        return info

    cmd = [
        ffprobe,
        "-v",
        "quiet",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        "-show_chapters",
        str(resolved),
    ]
    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        if proc.returncode != 0 or not proc.stdout.strip():
            return info
        data = json.loads(proc.stdout)
    except (OSError, subprocess.SubprocessError, json.JSONDecodeError):
        return info

    fmt = data.get("format") or {}
    if fmt.get("duration"):
        try:
            info["duration"] = round(float(fmt["duration"]), 2)
        except ValueError:
            pass
    if fmt.get("bit_rate"):
        try:
            info["bitrate"] = int(fmt["bit_rate"])
        except ValueError:
            pass
    if fmt.get("format_name"):
        info["format_name"] = fmt["format_name"]

    info["chapter_count"] = len(data.get("chapters") or [])

    for stream in data.get("streams") or []:
        ctype = stream.get("codec_type")
        tags = stream.get("tags") or {}
        disposition = stream.get("disposition") or {}
        if ctype == "video" and info["video_codec"] is None:
            # Ignore attached cover art images
            if disposition.get("attached_pic"):
                continue
            info["video_codec"] = stream.get("codec_name")
            info["width"] = stream.get("width")
            info["height"] = stream.get("height")
            info["aspect_ratio"] = stream.get("display_aspect_ratio")
            info["pix_fmt"] = stream.get("pix_fmt")
            info["fps"] = _parse_fps(stream.get("avg_frame_rate") or stream.get("r_frame_rate"))
            if stream.get("bit_rate"):
                try:
                    info["video_bitrate"] = int(stream["bit_rate"])
                except ValueError:
                    pass
            if info["video_bitrate"] is None:
                info["video_bitrate"] = _extract_mkv_tag_int(tags, "BPS")
        elif ctype == "audio":
            audio_br = None
            if stream.get("bit_rate"):
                try:
                    audio_br = int(stream["bit_rate"])
                except ValueError:
                    pass
            if audio_br is None:
                audio_br = _extract_mkv_tag_int(tags, "BPS")
            audio_bytes = _extract_mkv_tag_int(tags, "NUMBER_OF_BYTES")
            if audio_bytes is None and audio_br and info["duration"]:
                audio_bytes = int(round((audio_br * float(info["duration"])) / 8.0))
            info["audio_tracks"].append(
                {
                    "index": stream.get("index"),
                    "codec": stream.get("codec_name"),
                    "channels": stream.get("channels"),
                    "channel_layout": stream.get("channel_layout", ""),
                    "bitrate": audio_br,
                    "size_bytes": audio_bytes,
                    "sample_rate": stream.get("sample_rate"),
                    "language": tags.get("language", "und"),
                    "title": tags.get("title", ""),
                    "default": bool(disposition.get("default")),
                    "forced": bool(disposition.get("forced")),
                    "comment": bool(disposition.get("comment")),
                    "hearing_impaired": bool(disposition.get("hearing_impaired")),
                }
            )
        elif ctype == "subtitle":
            sub_br = None
            if stream.get("bit_rate"):
                try:
                    sub_br = int(stream["bit_rate"])
                except ValueError:
                    pass
            if sub_br is None:
                sub_br = _extract_mkv_tag_int(tags, "BPS")
            sub_bytes = _extract_mkv_tag_int(tags, "NUMBER_OF_BYTES")
            if sub_bytes is None and sub_br and info["duration"]:
                sub_bytes = int(round((sub_br * float(info["duration"])) / 8.0))
            info["subtitle_tracks"].append(
                {
                    "index": stream.get("index"),
                    "codec": stream.get("codec_name"),
                    "bitrate": sub_br,
                    "size_bytes": sub_bytes,
                    "language": tags.get("language", "und"),
                    "title": tags.get("title", ""),
                    "default": bool(disposition.get("default")),
                    "forced": bool(disposition.get("forced")),
                    "comment": bool(disposition.get("comment")),
                    "hearing_impaired": bool(disposition.get("hearing_impaired")),
                }
            )

    with _PROBE_CACHE_LOCK:
        if len(_PROBE_CACHE) >= _PROBE_CACHE_MAX:
            _PROBE_CACHE.clear()
        _PROBE_CACHE[cache_key] = info

    return info


def probe_videos_batch(rel_paths: list[str], *, limit: int = 50) -> dict[str, dict[str, Any]]:
    """Probe multiple video files in parallel (leveraging probe cache)."""
    targets: list[tuple[str, Path]] = []
    for raw in rel_paths[:limit]:
        try:
            resolved = resolve_safe_path(raw)
            if resolved.exists() and resolved.is_file() and is_video_file(resolved):
                targets.append((raw, resolved))
        except PermissionError:
            continue

    if not targets:
        return {}

    results: dict[str, dict[str, Any]] = {}
    with ThreadPoolExecutor(max_workers=min(6, len(targets))) as pool:
        future_map = {pool.submit(probe_video, p): raw for raw, p in targets}
        for fut, raw in future_map.items():
            try:
                results[raw] = fut.result(timeout=20)
            except Exception:
                continue
    return results


def get_or_create_thumbnail(path: Path) -> Path | None:
    """Generate and cache a JPEG thumbnail for a video using ffmpeg."""
    ffmpeg = find_ffmpeg()
    if not ffmpeg:
        return None

    resolved = path.resolve()
    stat = resolved.stat()
    digest = hashlib.sha1(f"{resolved}:{stat.st_mtime_ns}:{stat.st_size}".encode("utf-8")).hexdigest()
    thumb_path = config.thumbs_dir / f"{digest}.jpg"
    if thumb_path.exists() and thumb_path.stat().st_size > 0:
        return thumb_path

    # Seek to ~10% of video duration or 2s fallback
    meta = probe_video(resolved)
    seek_sec = 2.0
    if meta.get("duration") and meta["duration"] > 10:
        seek_sec = min(60.0, round(meta["duration"] * 0.1, 1))

    tmp_thumb = config.thumbs_dir / f"{digest}.tmp.jpg"
    cmd = [
        ffmpeg,
        "-y",
        "-ss",
        str(seek_sec),
        "-i",
        str(resolved),
        "-frames:v",
        "1",
        "-vf",
        "scale=320:-2",
        "-q:v",
        "5",
        str(tmp_thumb),
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, timeout=15, check=False)
        if proc.returncode == 0 and tmp_thumb.exists() and tmp_thumb.stat().st_size > 0:
            tmp_thumb.replace(thumb_path)
            return thumb_path
        # Retry at 0s for very short videos
        cmd[3] = "0"
        proc2 = subprocess.run(cmd, capture_output=True, timeout=15, check=False)
        if proc2.returncode == 0 and tmp_thumb.exists() and tmp_thumb.stat().st_size > 0:
            tmp_thumb.replace(thumb_path)
            return thumb_path
    except (OSError, subprocess.SubprocessError):
        pass
    finally:
        if tmp_thumb.exists():
            try:
                tmp_thumb.unlink()
            except OSError:
                pass
    return None


def get_disk_usage(path: Path) -> dict[str, int] | None:
    """Return total/used/free bytes for the filesystem containing path."""
    target = path
    while not target.exists() and target != target.parent:
        target = target.parent
    try:
        usage = shutil.disk_usage(target)
        return {
            "total": usage.total,
            "used": usage.used,
            "free": usage.free,
        }
    except OSError:
        return None


def get_system_hardware() -> dict[str, Any]:
    """Detect CPU count, RAM, disk space, and GPU passthrough devices in Linux/LXC."""
    cpu_count = os.cpu_count() or 1
    mem_total = None
    mem_avail = None

    if Path("/proc/meminfo").exists():
        try:
            for line in Path("/proc/meminfo").read_text(encoding="utf-8").splitlines():
                if line.startswith("MemTotal:"):
                    mem_total = int(line.split()[1]) * 1024
                elif line.startswith("MemAvailable:"):
                    mem_avail = int(line.split()[1]) * 1024
        except OSError:
            pass

    render_node = Path("/dev/dri/renderD128")
    has_dri = Path("/dev/dri").exists()
    render_exists = render_node.exists()
    render_accessible = render_exists and os.access(render_node, os.R_OK | os.W_OK)
    has_nvidia = shutil.which("nvidia-smi") is not None

    vaapi_driver = None
    vaapi_encode_codecs: list[str] = []
    if render_accessible and shutil.which("vainfo"):
        try:
            proc = subprocess.run(
                ["vainfo", "--display", "drm", "--device", str(render_node)],
                capture_output=True,
                text=True,
                timeout=5,
                check=False,
            )
            out = (proc.stdout or "") + "\n" + (proc.stderr or "")
            for line in out.splitlines():
                if "Driver version:" in line:
                    vaapi_driver = line.split("Driver version:", 1)[1].strip()
                if "VAEntrypointEncSlice" in line:
                    if "H264" in line and "H264" not in vaapi_encode_codecs:
                        vaapi_encode_codecs.append("H264")
                    if "HEVC" in line and "HEVC" not in vaapi_encode_codecs:
                        vaapi_encode_codecs.append("HEVC")
                    if "AV1" in line and "AV1" not in vaapi_encode_codecs:
                        vaapi_encode_codecs.append("AV1")
        except (OSError, subprocess.SubprocessError):
            pass

    return {
        "platform": platform.system(),
        "cpu_count": cpu_count,
        "mem_total": mem_total,
        "mem_available": mem_avail,
        "media_disk": get_disk_usage(config.media_root),
        "gpu": {
            "vaapi_qsv_dri": render_accessible or has_dri,
            "render_node_exists": render_exists,
            "render_node_accessible": render_accessible,
            "vaapi_driver": vaapi_driver,
            "vaapi_encode_codecs": vaapi_encode_codecs,
            "nvidia_smi": has_nvidia,
        },
    }
