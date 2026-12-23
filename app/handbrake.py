"""HandBrakeCLI primary encoding engine (full GUI parity) with automatic FFmpeg fallback."""

from __future__ import annotations

import os
import platform
import re
import shutil
import subprocess
from pathlib import Path
from typing import Any

from app.config import config
from app.media import find_ffmpeg, resolve_safe_path
from app.models import EncodeOptions

RESOLUTION_BOUNDS: dict[str, tuple[int, int]] = {
    "4320p": (7680, 4320),
    "2160p": (3840, 2160),
    "1440p": (2560, 1440),
    "1080p": (1920, 1080),
    "720p": (1280, 720),
    "576p": (1024, 576),
    "480p": (854, 480),
}

SVT_AV1_PRESET_MAP: dict[str, str] = {
    "ultrafast": "12",
    "superfast": "10",
    "veryfast": "9",
    "faster": "8",
    "fast": "7",
    "medium": "6",
    "slow": "5",
    "slower": "4",
    "veryslow": "3",
    "placebo": "2",
}

NVENC_PRESET_MAP: dict[str, str] = {
    "ultrafast": "fastest",
    "superfast": "fastest",
    "veryfast": "faster",
    "faster": "fast",
    "fast": "fast",
    "medium": "medium",
    "slow": "slow",
    "slower": "slower",
    "veryslow": "slowest",
    "placebo": "slowest",
}

QSV_PRESET_MAP: dict[str, str] = {
    "ultrafast": "speed",
    "superfast": "speed",
    "veryfast": "speed",
    "faster": "speed",
    "fast": "balanced",
    "medium": "balanced",
    "slow": "quality",
    "slower": "quality",
    "veryslow": "quality",
    "placebo": "quality",
}

# Built-in quick profiles inspired directly by HandBrake's official presets + Jellyfin best practices
QUICK_PROFILES: list[dict[str, Any]] = [
    {
        "id": "jellyfin_optimal_h265",
        "name": "🎬 Jellyfin Optimal — H.265 10-Bit MKV (Empfohlen)",
        "description": "Behält ALLE Tonspuren (Original/Copy), ALLE Untertitel (SRT/ASS/PGS), Kapitel, Metadaten, 10-Bit/HDR & Original-Datum",
        "options": {
            "use_handbrake_preset": False,
            "container": "mkv",
            "web_optimized": False,
            "video_encoder": "x265_10bit",
            "quality_mode": "rf",
            "rf": 22,
            "encoder_preset": "medium",
            "max_resolution": "original",
            "framerate": "same",
            "framerate_mode": "pfr",
            "audio_mode": "copy",
            "all_audio_tracks": True,
            "subtitle_mode": "all",
            "include_chapters": True,
            "keep_metadata": True,
            "preserve_timestamps": True,
            "skip_if_larger": True,
        },
    },
    {
        "id": "jellyfin_intel_gpu_h265",
        "name": "⚡ Jellyfin Intel GPU — H.265 VAAPI MKV (Schnell)",
        "description": "Nutzt Intel QuickSync/VAAPI Hardware-Encoding (UHD 630 / N100 etc.) und behält alle Tonspuren, Untertitel, Kapitel & Metadaten",
        "options": {
            "use_handbrake_preset": False,
            "container": "mkv",
            "web_optimized": False,
            "video_encoder": "vaapi_h265",
            "quality_mode": "rf",
            "rf": 24,
            "encoder_preset": "medium",
            "max_resolution": "original",
            "framerate": "same",
            "framerate_mode": "pfr",
            "audio_mode": "copy",
            "all_audio_tracks": True,
            "subtitle_mode": "all",
            "include_chapters": True,
            "keep_metadata": True,
            "preserve_timestamps": True,
            "skip_if_larger": True,
        },
    },
    {
        "id": "jellyfin_direct_play_h264",
        "name": "🎬 Jellyfin Direct Play — H.264 MKV (Alle Geräte)",
        "description": "Läuft ohne Transcoding auf jedem TV/Browser/Handy; behält alle Tonspuren (AAC 192k), alle Untertitel, Kapitel & Metadaten",
        "options": {
            "use_handbrake_preset": False,
            "container": "mkv",
            "web_optimized": False,
            "video_encoder": "x264",
            "quality_mode": "rf",
            "rf": 20,
            "encoder_preset": "medium",
            "encoder_profile": "high",
            "encoder_level": "4.1",
            "max_resolution": "original",
            "framerate": "same",
            "framerate_mode": "pfr",
            "audio_mode": "aac_192",
            "all_audio_tracks": True,
            "subtitle_mode": "all",
            "include_chapters": True,
            "keep_metadata": True,
            "preserve_timestamps": True,
            "skip_if_larger": True,
        },
    },
    {
        "id": "jellyfin_compact_h265_1080p",
        "name": "🎬 Jellyfin Platzsparer — H.265 MKV Max. 1080p",
        "description": "Starke Verkleinerung (RF 25, max. 1080p) bei vollem Erhalt aller Tonspuren, Untertitel, Kapitel & Metadaten",
        "options": {
            "use_handbrake_preset": False,
            "container": "mkv",
            "web_optimized": False,
            "video_encoder": "x265_10bit",
            "quality_mode": "rf",
            "rf": 25,
            "encoder_preset": "medium",
            "max_resolution": "1080p",
            "framerate": "same",
            "framerate_mode": "pfr",
            "audio_mode": "aac_192",
            "all_audio_tracks": True,
            "subtitle_mode": "all",
            "include_chapters": True,
            "keep_metadata": True,
            "preserve_timestamps": True,
            "skip_if_larger": True,
        },
    },
    {
        "id": "balanced_h265",
        "name": "MP4 Platzsparer (H.265 Web-Optimiert)",
        "description": "Kompakte MP4-Datei für Web & Mobilgeräte (x265 RF 24, AAC Stereo)",
        "options": {
            "use_handbrake_preset": False,
            "container": "mp4",
            "web_optimized": True,
            "video_encoder": "x265",
            "quality_mode": "rf",
            "rf": 24,
            "encoder_preset": "medium",
            "max_resolution": "original",
            "framerate": "same",
            "framerate_mode": "pfr",
            "audio_mode": "aac_128",
            "all_audio_tracks": True,
            "subtitle_mode": "all",
            "include_chapters": True,
            "keep_metadata": True,
            "preserve_timestamps": True,
        },
    },
    {
        "id": "hb_fast_1080p30",
        "name": "HandBrake: Fast 1080p30",
        "description": "Original HandBrake Standard-Preset (H.264, schnell & kompatibel)",
        "options": {
            "use_handbrake_preset": True,
            "handbrake_preset": "Fast 1080p30",
            "container": "mp4",
            "web_optimized": True,
            "video_encoder": "x264",
            "quality_mode": "rf",
            "rf": 22,
            "encoder_preset": "fast",
            "max_resolution": "1080p",
            "framerate": "30",
            "framerate_mode": "pfr",
            "audio_mode": "aac_128",
            "all_audio_tracks": False,
            "subtitle_mode": "scan",
            "include_chapters": True,
            "keep_metadata": True,
            "preserve_timestamps": True,
        },
    },
    {
        "id": "hb_hq_1080p30",
        "name": "HandBrake: HQ 1080p30 Surround",
        "description": "Hohe Qualität für Filme & Serien (H.264 RF 20, 1080p)",
        "options": {
            "use_handbrake_preset": True,
            "handbrake_preset": "HQ 1080p30 Surround",
            "container": "mp4",
            "web_optimized": True,
            "video_encoder": "x264",
            "quality_mode": "rf",
            "rf": 20,
            "encoder_preset": "slow",
            "max_resolution": "1080p",
            "framerate": "30",
            "framerate_mode": "pfr",
            "audio_mode": "aac_192",
            "all_audio_tracks": False,
            "subtitle_mode": "scan",
            "include_chapters": True,
            "keep_metadata": True,
            "preserve_timestamps": True,
        },
    },
    {
        "id": "av1_modern",
        "name": "AV1 Ultra-Effizienz (SVT-AV1 10-Bit MKV)",
        "description": "Kleinste Dateigröße für moderne Jellyfin-Clients (behält alle Spuren & Kapitel)",
        "options": {
            "use_handbrake_preset": False,
            "container": "mkv",
            "web_optimized": False,
            "video_encoder": "svt_av1_10bit",
            "quality_mode": "rf",
            "rf": 30,
            "encoder_preset": "medium",
            "max_resolution": "original",
            "framerate": "same",
            "framerate_mode": "pfr",
            "audio_mode": "copy",
            "all_audio_tracks": True,
            "subtitle_mode": "all",
            "include_chapters": True,
            "keep_metadata": True,
            "preserve_timestamps": True,
        },
    },
]

_HB_PROGRESS_RE = re.compile(
    r"Encoding:\s+task\s+(?P<task>\d+\s+of\s+\d+),\s+(?P<percent>\d+(?:\.\d+)?)\s*%"
    r"(?:\s*\((?P<fps>\d+(?:\.\d+)?)\s*fps,\s*avg\s*(?P<avg_fps>\d+(?:\.\d+)?)\s*fps,\s*ETA\s*(?P<eta>[^)]+)\))?"
)


def find_handbrake_cli() -> str | None:
    """Locate HandBrakeCLI executable."""
    if config.handbrake_bin and Path(config.handbrake_bin).exists():
        return config.handbrake_bin
    for name in ("HandBrakeCLI", "handbrake-cli"):
        found = shutil.which(name)
        if found:
            return found
    return None


_HB_ENCODERS_CACHE: set[str] | None = None
_FF_ENCODERS_CACHE: set[str] | None = None
_QSV_RUNTIME_CACHE: bool | None = None
_VAAPI_PROBE_CACHE: dict[str, tuple[bool, dict[str, str], list[str], str]] = {}


def clear_gpu_probe_caches() -> None:
    """Reset cached GPU/encoder detection after driver installation."""
    global _HB_ENCODERS_CACHE, _FF_ENCODERS_CACHE, _QSV_RUNTIME_CACHE
    _HB_ENCODERS_CACHE = None
    _FF_ENCODERS_CACHE = None
    _QSV_RUNTIME_CACHE = None
    _VAAPI_PROBE_CACHE.clear()


def probe_vaapi_encoder(vcodec: str) -> tuple[bool, dict[str, str], list[str], str]:
    """Probe working VAAPI driver (iHD vs iHD low_power vs i965) for vcodec on Linux.

    Returns (ok, env_overrides, extra_encoder_args, last_error).
    """
    if platform.system() != "Linux":
        return True, {}, [], ""

    if vcodec in _VAAPI_PROBE_CACHE:
        return _VAAPI_PROBE_CACHE[vcodec]

    ff_bin = find_ffmpeg()
    dri_dev = "/dev/dri/renderD128" if os.path.exists("/dev/dri/renderD128") else "/dev/dri/card0"
    if not ff_bin or not os.path.exists(dri_dev):
        res = (False, {}, [], f"GPU-Gerät {dri_dev} fehlt im Container.")
        _VAAPI_PROBE_CACHE[vcodec] = res
        return res

    candidates: list[tuple[dict[str, str], list[str]]] = [
        ({}, []),
        ({}, ["-low_power", "1"]),
        ({"LIBVA_DRIVER_NAME": "i965"}, []),
        ({"LIBVA_DRIVER_NAME": "iHD"}, []),
        ({"LIBVA_DRIVER_NAME": "iHD"}, ["-low_power", "1"]),
    ]

    last_err = ""
    for env_override, extra_args in candidates:
        test_env = os.environ.copy()
        test_env.update(env_override)
        test_cmd = [
            ff_bin,
            "-hide_banner",
            "-v",
            "error",
            "-init_hw_device",
            f"vaapi=va:{dri_dev}",
            "-filter_hw_device",
            "va",
            "-f",
            "lavfi",
            "-i",
            "testsrc=duration=0.1:size=320x180:rate=24",
            "-frames:v",
            "1",
            "-vf",
            "format=nv12,hwupload",
            "-c:v",
            vcodec,
            *extra_args,
            "-rc_mode",
            "CQP",
            "-qp",
            "24",
            "-f",
            "null",
            "-",
        ]
        try:
            proc = subprocess.run(
                test_cmd,
                env=test_env,
                capture_output=True,
                text=True,
                timeout=6,
                check=False,
            )
            if proc.returncode == 0:
                res = (True, env_override, extra_args, "")
                _VAAPI_PROBE_CACHE[vcodec] = res
                return res
            last_err = (proc.stderr or proc.stdout or "").strip()
        except (OSError, subprocess.SubprocessError) as exc:
            last_err = str(exc)

    # Do not permanently cache failures so installing drivers works immediately,
    # or clear via clear_gpu_probe_caches()
    return False, {}, [], last_err


def get_ffmpeg_runtime_env(options: EncodeOptions) -> tuple[dict[str, str], str | None]:
    """Return environment overrides (e.g. LIBVA_DRIVER_NAME) and pre-flight hint for VAAPI."""
    if platform.system() != "Linux":
        return {}, None
    encoder = options.video_encoder
    if encoder.startswith("qsv_") and not is_qsv_runtime_working():
        encoder = "vaapi_" + encoder[4:]
    if not encoder.startswith("vaapi_"):
        return {}, None

    vcodec = FFMPEG_CODEC_MAP.get(encoder, "hevc_vaapi")
    ok, env_override, _, last_err = probe_vaapi_encoder(vcodec)
    if ok:
        return env_override, None

    hint = (
        f"Intel Hardware-Encoder ({vcodec}) konnte nicht gestartet werden. "
        "Auf Debian/Ubuntu LXC fehlt meist 'intel-media-va-driver-non-free' (aus dem non-free Repo). "
        "Lösung: Klicke oben rechts auf '⚙ Server -> 🔧 Intel GPU-Treiber installieren' "
        "(oder im LXC: bash setup-intel-gpu.sh)."
    )
    if last_err:
        hint += f"\nDetails: {last_err}"
    return {}, hint


def is_qsv_runtime_working() -> bool:
    """Test whether FFmpeg can actually initialize an Intel MFX/QSV session on Linux.

    Many Debian/Ubuntu LXC setups have working VAAPI on /dev/dri/renderD128 but lack
    the proprietary libmfx/libvpl QSV runtime (causing 'Error creating a MFX session: -9').
    """
    global _QSV_RUNTIME_CACHE
    if _QSV_RUNTIME_CACHE is not None:
        return _QSV_RUNTIME_CACHE

    if platform.system() != "Linux":
        _QSV_RUNTIME_CACHE = True
        return True

    ff_bin = find_ffmpeg()
    dri_dev = "/dev/dri/renderD128" if os.path.exists("/dev/dri/renderD128") else "/dev/dri/card0"
    if not ff_bin or not os.path.exists(dri_dev):
        _QSV_RUNTIME_CACHE = False
        return False

    try:
        proc = subprocess.run(
            [
                ff_bin,
                "-hide_banner",
                "-v",
                "error",
                "-init_hw_device",
                f"vaapi=va:{dri_dev}",
                "-init_hw_device",
                "qsv=qs@va",
                "-f",
                "lavfi",
                "-i",
                "color=c=black:s=64x64:d=0.05",
                "-frames:v",
                "1",
                "-f",
                "null",
                "-",
            ],
            capture_output=True,
            text=True,
            timeout=6,
            check=False,
        )
        _QSV_RUNTIME_CACHE = proc.returncode == 0
    except (OSError, subprocess.SubprocessError):
        _QSV_RUNTIME_CACHE = False

    return _QSV_RUNTIME_CACHE

GPU_ENCODER_IDS: tuple[str, ...] = (
    "qsv_h264",
    "qsv_h265",
    "qsv_av1",
    "vaapi_h264",
    "vaapi_h265",
    "vaapi_av1",
    "nvenc_h264",
    "nvenc_h265",
    "nvenc_av1",
)

FFMPEG_CODEC_MAP: dict[str, str] = {
    "x264": "libx264",
    "x264_10bit": "libx264",
    "x265": "libx265",
    "x265_10bit": "libx265",
    "x265_12bit": "libx265",
    "svt_av1": "libsvtav1",
    "svt_av1_10bit": "libsvtav1",
    "VP9": "libvpx-vp9",
    "VP8": "libvpx",
    "mpeg4": "mpeg4",
    "mpeg2": "mpeg2video",
    "nvenc_h264": "h264_nvenc",
    "nvenc_h265": "hevc_nvenc",
    "nvenc_av1": "av1_nvenc",
    "qsv_h264": "h264_qsv",
    "qsv_h265": "hevc_qsv",
    "qsv_av1": "av1_qsv",
    "vaapi_h264": "h264_vaapi",
    "vaapi_h265": "hevc_vaapi",
    "vaapi_av1": "av1_vaapi",
}


def get_handbrake_supported_encoders() -> set[str]:
    """Discover video encoders actually compiled into the installed HandBrakeCLI."""
    global _HB_ENCODERS_CACHE
    if _HB_ENCODERS_CACHE is not None:
        return _HB_ENCODERS_CACHE

    hb_bin = find_handbrake_cli()
    if not hb_bin:
        _HB_ENCODERS_CACHE = set()
        return _HB_ENCODERS_CACHE

    found: set[str] = set()
    try:
        proc = subprocess.run([hb_bin, "--help"], capture_output=True, text=True, timeout=8, check=False)
        text = (proc.stdout or "") + "\n" + (proc.stderr or "")
        in_enc_block = False
        for line in text.splitlines():
            if "--encoder <string>" in line or "-e, --encoder" in line:
                in_enc_block = True
                continue
            if in_enc_block:
                if line.strip().startswith("-"):
                    break
                for token in re.findall(r"[a-zA-Z0-9_]+", line):
                    if token in FFMPEG_CODEC_MAP:
                        found.add(token)
    except (OSError, subprocess.SubprocessError):
        pass

    _HB_ENCODERS_CACHE = found
    return found


def get_ffmpeg_supported_encoders() -> set[str]:
    """Discover video encoders compiled into the installed FFmpeg binary."""
    global _FF_ENCODERS_CACHE
    if _FF_ENCODERS_CACHE is not None:
        return _FF_ENCODERS_CACHE

    ff_bin = find_ffmpeg()
    if not ff_bin:
        _FF_ENCODERS_CACHE = set()
        return _FF_ENCODERS_CACHE

    found: set[str] = set()
    try:
        proc = subprocess.run(
            [ff_bin, "-hide_banner", "-encoders"],
            capture_output=True,
            text=True,
            timeout=8,
            check=False,
        )
        for line in (proc.stdout or "").splitlines():
            parts = line.strip().split()
            if len(parts) >= 2 and parts[0].startswith("V"):
                found.add(parts[1])
    except (OSError, subprocess.SubprocessError):
        pass

    _FF_ENCODERS_CACHE = found
    return found


def get_engine_capabilities() -> dict[str, Any]:
    """Detect installed HandBrakeCLI and FFmpeg binaries, versions, and GPU encoder support."""
    hb_bin = find_handbrake_cli()
    ff_bin = find_ffmpeg()

    hb_version = None
    if hb_bin:
        try:
            proc = subprocess.run([hb_bin, "--version"], capture_output=True, text=True, timeout=5, check=False)
            output = (proc.stdout or proc.stderr or "").strip()
            for line in output.splitlines():
                if "HandBrake" in line:
                    hb_version = line.strip()
                    break
            if not hb_version and output:
                hb_version = output.splitlines()[0].strip()
        except (OSError, subprocess.SubprocessError):
            hb_version = "HandBrakeCLI"

    ff_version = None
    if ff_bin:
        try:
            proc = subprocess.run([ff_bin, "-version"], capture_output=True, text=True, timeout=5, check=False)
            output = (proc.stdout or "").strip()
            if output:
                ff_version = output.splitlines()[0].strip()
        except (OSError, subprocess.SubprocessError):
            ff_version = "ffmpeg"

    hb_encs = get_handbrake_supported_encoders()
    ff_encs = get_ffmpeg_supported_encoders()
    hb_gpu = [e for e in GPU_ENCODER_IDS if e in hb_encs]
    ff_gpu = [e for e in GPU_ENCODER_IDS if FFMPEG_CODEC_MAP.get(e) in ff_encs]

    active_default = "handbrake" if hb_bin else ("ffmpeg" if ff_bin else "none")
    if config.default_engine == "ffmpeg" and ff_bin:
        active_default = "ffmpeg"
    elif config.default_engine == "handbrake" and hb_bin:
        active_default = "handbrake"

    return {
        "handbrake_available": hb_bin is not None,
        "handbrake_bin": hb_bin,
        "handbrake_version": hb_version,
        "handbrake_gpu_encoders": hb_gpu,
        "ffmpeg_available": ff_bin is not None,
        "ffmpeg_bin": ff_bin,
        "ffmpeg_version": ff_version,
        "ffmpeg_gpu_encoders": ff_gpu,
        "active_engine": active_default,
    }


def list_handbrake_presets() -> list[dict[str, str]]:
    """Query HandBrakeCLI --preset-list to discover all installed official presets."""
    hb_bin = find_handbrake_cli()
    if not hb_bin:
        return []

    try:
        proc = subprocess.run(
            [hb_bin, "--preset-list"],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return []

    text = proc.stdout or proc.stderr or ""
    presets: list[dict[str, str]] = []
    current_category = "General"

    for raw_line in text.splitlines():
        line = raw_line.rstrip()
        stripped = line.strip()
        if not stripped:
            continue
        if stripped.endswith("/") and not stripped.startswith("+"):
            current_category = stripped.rstrip("/").strip()
        elif stripped.startswith("+ "):
            name = stripped[2:].strip()
            if name and not name.startswith("HandBrake"):
                presets.append({"category": current_category, "name": name})
        elif raw_line.startswith("    ") and not raw_line.startswith("        "):
            if not stripped.startswith(("+", "<", ">")):
                presets.append({"category": current_category, "name": stripped})

    seen: set[str] = set()
    unique: list[dict[str, str]] = []
    for item in presets:
        if item["name"] not in seen:
            seen.add(item["name"])
            unique.append(item)
    return unique


def resolve_engine(
    requested: str,
    encoder: str | None = None,
    *,
    use_handbrake_preset: bool = False,
) -> str:
    """Resolve 'auto', 'handbrake', or 'ffmpeg' to an available backend.

    When 'auto' is selected and a GPU encoder (QSV/VAAPI/NVENC) is chosen that the
    distro HandBrakeCLI binary was compiled without, automatically route to FFmpeg.
    """
    hb_bin = find_handbrake_cli()
    ff_bin = find_ffmpeg()

    effective = config.default_engine if requested == "auto" else requested

    if (
        effective == "auto"
        and not use_handbrake_preset
        and encoder
        and encoder in GPU_ENCODER_IDS
        and hb_bin
        and ff_bin
    ):
        hb_encs = get_handbrake_supported_encoders()
        ff_encs = get_ffmpeg_supported_encoders()
        ff_codec = FFMPEG_CODEC_MAP.get(encoder)
        if encoder not in hb_encs and ff_codec and ff_codec in ff_encs:
            return "ffmpeg"

    if effective == "handbrake":
        if hb_bin:
            return "handbrake"
        if ff_bin:
            return "ffmpeg"
    elif effective == "ffmpeg":
        if ff_bin:
            return "ffmpeg"
        if hb_bin:
            return "handbrake"
    else:
        if hb_bin:
            return "handbrake"
        if ff_bin:
            return "ffmpeg"

    raise RuntimeError(
        "Weder HandBrakeCLI noch FFmpeg gefunden. Bitte installiere handbrake-cli oder ffmpeg."
    )


def _safe_srt_path(raw_path: str) -> Path | None:
    cleaned = raw_path.strip()
    if not cleaned:
        return None
    resolved = resolve_safe_path(cleaned)
    if not resolved.exists() or not resolved.is_file():
        raise FileNotFoundError(f"Externe Untertiteldatei nicht gefunden: {cleaned}")
    return resolved


def build_handbrake_command(
    input_path: Path,
    output_path: Path,
    options: EncodeOptions,
    hb_bin: str,
    *,
    validate_external_files: bool = True,
) -> list[str]:
    """Build a complete HandBrakeCLI command line covering all HandBrake GUI tabs."""
    cmd: list[str] = [hb_bin, "-i", str(input_path), "-o", str(output_path)]

    # ---- Range & Title ----
    if options.title_number > 0:
        cmd.extend(["-t", str(options.title_number)])

    start = options.range_start.strip()
    end = options.range_end.strip()
    if options.range_mode == "chapters" and (start or end):
        if start and end:
            cmd.extend(["-c", f"{start}-{end}"])
        elif start:
            cmd.extend(["-c", start])
    elif options.range_mode == "seconds":
        if start:
            cmd.extend(["--start-at", f"seconds:{start}"])
        if end:
            cmd.extend(["--stop-at", f"seconds:{end}"])
    elif options.range_mode == "frames":
        if start:
            cmd.extend(["--start-at", f"frames:{start}"])
        if end:
            cmd.extend(["--stop-at", f"frames:{end}"])

    # ---- Native HandBrakeCLI Preset Mode ----
    if options.use_handbrake_preset and options.handbrake_preset.strip():
        cmd.extend(["-Z", options.handbrake_preset.strip()])
        fmt_map = {"mp4": "av_mp4", "mkv": "av_mkv", "webm": "av_webm"}
        cmd.extend(["-f", fmt_map[options.container]])
        if options.container == "mp4" and options.web_optimized:
            cmd.append("--optimize")
        if options.align_av:
            cmd.append("--align-av")
        if not options.include_chapters:
            cmd.append("--no-markers")
        return cmd

    # ---- Tab 1: Summary / Container ----
    fmt_map = {"mp4": "av_mp4", "mkv": "av_mkv", "webm": "av_webm"}
    cmd.extend(["-f", fmt_map[options.container]])
    if options.container == "mp4":
        if options.web_optimized:
            cmd.append("--optimize")
        if options.ipod_atom:
            cmd.append("--ipod-atom")
    if options.align_av:
        cmd.append("--align-av")

    # ---- Tab 2: Dimensions ----
    if options.max_resolution == "custom":
        if options.custom_width:
            cmd.extend(["--maxWidth", str(options.custom_width)])
        if options.custom_height:
            cmd.extend(["--maxHeight", str(options.custom_height)])
    elif options.max_resolution in RESOLUTION_BOUNDS:
        max_w, max_h = RESOLUTION_BOUNDS[options.max_resolution]
        cmd.extend(["--maxWidth", str(max_w), "--maxHeight", str(max_h)])

    if options.allow_upscaling:
        cmd.append("--allow-upscaling")

    anamorphic_map = {
        "auto": "--auto-anamorphic",
        "loose": "--loose-anamorphic",
        "none": "--non-anamorphic",
        "custom": "--custom-anamorphic",
    }
    if options.max_resolution != "original" or options.anamorphic != "auto":
        cmd.append(anamorphic_map[options.anamorphic])

    if options.crop_mode == "none":
        cmd.extend(["--crop", "0:0:0:0"])
    elif options.crop_mode == "custom":
        cmd.extend(
            [
                "--crop",
                f"{options.crop_top}:{options.crop_bottom}:{options.crop_left}:{options.crop_right}",
            ]
        )

    if options.rotation != 0 or options.hflip:
        cmd.append(f"--rotate=angle={options.rotation}:hflip={1 if options.hflip else 0}")

    if options.pad_mode == "custom" and any(
        (options.pad_top, options.pad_bottom, options.pad_left, options.pad_right)
    ):
        cmd.extend(
            [
                "--pad",
                f"{options.pad_top}:{options.pad_bottom}:{options.pad_left}:{options.pad_right}",
            ]
        )

    # ---- Tab 3: Filters ----
    if options.detelecine == "default":
        cmd.append("--detelecine")
    if options.comb_detect == "default":
        cmd.append("--comb-detect")
    if options.deinterlace == "yadif":
        cmd.append(f"--deinterlace={options.deinterlace_preset}")
    elif options.deinterlace == "decomb":
        cmd.append(f"--decomb={options.deinterlace_preset}")
    elif options.deinterlace == "bwdif":
        preset = options.deinterlace_preset if options.deinterlace_preset in ("default", "bob") else "default"
        cmd.append(f"--bwdif={preset}")

    if options.denoise == "nlmeans":
        cmd.append(f"--nlmeans={options.denoise_preset}")
        if options.denoise_tune != "none":
            cmd.append(f"--nlmeans-tune={options.denoise_tune}")
    elif options.denoise == "hqdn3d":
        cmd.append(f"--hqdn3d={options.denoise_preset}")

    if options.chroma_smooth != "off":
        cmd.append(f"--chroma-smooth={options.chroma_smooth}")

    if options.sharpen == "unsharp":
        cmd.append(f"--unsharp={options.sharpen_preset}")
    elif options.sharpen == "lapsharp":
        cmd.append(f"--lapsharp={options.sharpen_preset}")

    if options.deblock != "off":
        cmd.append(f"--deblock={options.deblock}")

    if options.colorspace != "off":
        cmd.append(f"--colorspace={options.colorspace}")

    if options.grayscale:
        cmd.append("--grayscale")

    # ---- Tab 4: Video ----
    encoder = options.video_encoder
    if options.container == "webm" and encoder not in ("svt_av1", "svt_av1_10bit", "VP9", "VP8"):
        encoder = "VP9"
    cmd.extend(["-e", encoder])

    if options.quality_mode == "bitrate":
        cmd.extend(["-b", str(options.video_bitrate_kbps)])
        if options.two_pass:
            cmd.append("--two-pass")
            if options.turbo_first_pass:
                cmd.append("--turbo")
    else:
        cmd.extend(["-q", f"{options.rf:g}"])

    # Encoder preset
    if encoder in ("x264", "x264_10bit", "x265", "x265_10bit", "x265_12bit"):
        cmd.extend(["--encoder-preset", options.encoder_preset])
    elif encoder in ("svt_av1", "svt_av1_10bit"):
        cmd.extend(["--encoder-preset", SVT_AV1_PRESET_MAP.get(options.encoder_preset, "6")])
    elif encoder.startswith("nvenc_"):
        cmd.extend(["--encoder-preset", NVENC_PRESET_MAP.get(options.encoder_preset, "medium")])
    elif encoder.startswith("qsv_"):
        cmd.extend(["--encoder-preset", QSV_PRESET_MAP.get(options.encoder_preset, "balanced")])

    if options.encoder_tune != "none" and encoder in ("x264", "x264_10bit", "x265", "x265_10bit", "x265_12bit"):
        cmd.extend(["--encoder-tune", options.encoder_tune])

    if options.encoder_profile != "auto" and not encoder.startswith(("VP", "mpeg")):
        cmd.extend(["--encoder-profile", options.encoder_profile])

    if options.encoder_level != "auto" and not encoder.startswith(("VP", "mpeg")):
        cmd.extend(["--encoder-level", options.encoder_level])

    if options.extra_encoder_opts.strip():
        cmd.extend(["-x", options.extra_encoder_opts.strip()])

    # Framerate & mode
    if options.framerate != "same":
        cmd.extend(["-r", options.framerate])
    if options.framerate_mode == "cfr":
        cmd.append("--cfr")
    elif options.framerate_mode == "vfr":
        cmd.append("--vfr")
    elif options.framerate != "same":
        cmd.append("--pfr")

    # ---- Tab 5: Audio ----
    if options.audio_tracks:
        tracks = options.audio_tracks
        cmd.extend(["-a", ",".join(t.source_track.strip() or "1" for t in tracks)])
        cmd.extend(["-E", ",".join(t.codec for t in tracks)])
        cmd.extend(
            [
                "-B",
                ",".join(
                    "auto" if t.codec.startswith(("copy", "flac")) else str(t.bitrate)
                    for t in tracks
                ),
            ]
        )
        cmd.extend(
            [
                "-6",
                ",".join(
                    "auto" if t.codec.startswith("copy") else t.mixdown
                    for t in tracks
                ),
            ]
        )
        cmd.extend(
            [
                "-R",
                ",".join(
                    "auto" if t.codec.startswith("copy") else t.samplerate
                    for t in tracks
                ),
            ]
        )
        if any(t.gain != 0 for t in tracks):
            cmd.extend(["--gain", ",".join(f"{t.gain:g}" for t in tracks)])
        if any(t.drc > 0 for t in tracks):
            cmd.extend(["-D", ",".join(f"{t.drc:g}" for t in tracks)])
        if any(t.name.strip() for t in tracks):
            cmd.extend(["--aname", ",".join(t.name.strip() for t in tracks)])
    else:
        if options.all_audio_tracks:
            cmd.append("--all-audio")

        if options.audio_mode == "copy":
            cmd.extend(["-E", "copy"])
        else:
            audio_defaults = {
                "aac_128": ("av_aac", "128", "stereo"),
                "aac_192": ("av_aac", "192", "stereo"),
                "opus_128": ("opus", "128", "stereo"),
                "ac3_384": ("ac3", "384", "5point1"),
            }
            codec, bitrate, default_mix = audio_defaults[options.audio_mode]
            mixdown = default_mix if options.audio_mixdown == "auto" else options.audio_mixdown
            cmd.extend(["-E", codec, "-B", bitrate, "-6", mixdown])
            if options.audio_samplerate != "auto":
                cmd.extend(["-R", options.audio_samplerate])
            if options.audio_gain != 0:
                cmd.extend(["--gain", f"{options.audio_gain:g}"])
            if options.audio_drc > 0:
                cmd.extend(["-D", f"{options.audio_drc:g}"])

    # ---- Tab 6: Subtitles ----
    if options.subtitle_mode == "all":
        cmd.append("--all-subtitles")
    elif options.subtitle_mode == "scan":
        cmd.extend(["--subtitle", "scan"])
        if options.subtitle_forced:
            cmd.append("--subtitle-forced")
        if options.subtitle_burned:
            cmd.append("--subtitle-burned")
    elif options.subtitle_mode == "custom" and options.subtitle_tracks.strip():
        cmd.extend(["--subtitle", options.subtitle_tracks.strip()])
        if options.subtitle_burned:
            if options.subtitle_burn_track:
                cmd.append(f"--subtitle-burned={options.subtitle_burn_track}")
            else:
                cmd.append("--subtitle-burned")
        if options.subtitle_forced:
            cmd.append("--subtitle-forced")
    else:
        cmd.extend(["--subtitle", "none"])

    if options.external_srt_path.strip():
        srt = (
            _safe_srt_path(options.external_srt_path)
            if validate_external_files
            else Path(options.external_srt_path.strip())
        )
        if srt:
            cmd.extend(
                [
                    "--srt-file",
                    str(srt),
                    "--srt-codeset",
                    "UTF-8",
                    "--srt-lang",
                    options.external_srt_lang.strip() or "deu",
                ]
            )

    # ---- Tab 7: Chapters & Metadata ----
    if options.include_chapters:
        cmd.append("--markers")
    else:
        cmd.append("--no-markers")

    # HandBrakeCLI preserves common metadata by default; only strip if explicitly disabled
    if not options.keep_metadata:
        cmd.append("--no-metadata")

    return cmd


def build_ffmpeg_command(
    input_path: Path,
    output_path: Path,
    options: EncodeOptions,
    ffmpeg_bin: str,
    *,
    validate_external_files: bool = True,
) -> list[str]:
    """Build an FFmpeg command line matching EncodeOptions as closely as possible."""
    cmd: list[str] = [
        ffmpeg_bin,
        "-y",
        "-hide_banner",
        "-loglevel",
        "warning",
        "-progress",
        "pipe:1",
        "-nostats",
    ]

    encoder = options.video_encoder
    # On Linux, if user picked Intel QSV (qsv_*) but the proprietary MFX session fails
    # (Error creating a MFX session: -9), transparently fall back to VAAPI on the exact
    # same Intel QuickSync GPU hardware (/dev/dri/renderD128).
    if encoder.startswith("qsv_") and platform.system() == "Linux" and not is_qsv_runtime_working():
        encoder = "vaapi_" + encoder[4:]

    use_vaapi = encoder.startswith("vaapi_")
    use_qsv = encoder.startswith("qsv_")
    dri_dev = "/dev/dri/renderD128" if os.path.exists("/dev/dri/renderD128") else "/dev/dri/card0"

    vaapi_extra_args: list[str] = []
    if use_vaapi:
        cmd.extend(
            [
                "-init_hw_device",
                f"vaapi=va:{dri_dev}",
                "-filter_hw_device",
                "va",
            ]
        )
        if validate_external_files and platform.system() == "Linux":
            vcodec_probe = FFMPEG_CODEC_MAP.get(encoder, "hevc_vaapi")
            _, _, vaapi_extra_args, _ = probe_vaapi_encoder(vcodec_probe)
    elif use_qsv and platform.system() == "Linux":
        cmd.extend(
            [
                "-init_hw_device",
                f"vaapi=va:{dri_dev}",
                "-init_hw_device",
                "qsv=qs@va",
                "-filter_hw_device",
                "qs",
            ]
        )

    # Range in seconds
    if options.range_mode == "seconds" and options.range_start.strip():
        cmd.extend(["-ss", options.range_start.strip()])

    cmd.extend(["-i", str(input_path)])

    srt_path = None
    if options.external_srt_path.strip():
        srt_path = (
            _safe_srt_path(options.external_srt_path)
            if validate_external_files
            else Path(options.external_srt_path.strip())
        )
        if srt_path:
            cmd.extend(["-i", str(srt_path)])

    if options.range_mode == "seconds" and options.range_end.strip():
        cmd.extend(["-t", options.range_end.strip()])

    # Stream mapping
    cmd.extend(["-map", "0:v:0"])
    if options.audio_tracks:
        for t in options.audio_tracks:
            try:
                idx = max(0, int(t.source_track.strip()) - 1)
            except ValueError:
                idx = 0
            cmd.extend(["-map", f"0:a:{idx}?"])
    elif options.all_audio_tracks:
        cmd.extend(["-map", "0:a?"])
    else:
        cmd.extend(["-map", "0:a:0?"])

    if options.subtitle_mode == "all":
        cmd.extend(["-map", "0:s?"])
    elif options.subtitle_mode == "custom" and options.subtitle_tracks.strip():
        for part in options.subtitle_tracks.split(","):
            part = part.strip()
            if part.isdigit():
                cmd.extend(["-map", f"0:s:{max(0, int(part) - 1)}?"])
    elif not srt_path:
        cmd.append("-sn")

    if srt_path:
        cmd.extend(["-map", "1:0"])

    # Chapters, metadata & MKV attachments (fonts for ASS subtitles, embedded cover art)
    if not options.include_chapters:
        cmd.extend(["-map_chapters", "-1"])

    if options.keep_metadata:
        cmd.extend(["-map_metadata", "0"])
        if options.container == "mkv":
            cmd.extend(["-map", "0:t?", "-c:t", "copy"])
    else:
        cmd.extend(["-map_metadata", "-1"])

    # Video codec mapping
    vcodec = FFMPEG_CODEC_MAP.get(encoder, "libx265")
    if options.container == "webm" and vcodec not in ("libsvtav1", "libvpx-vp9", "libvpx"):
        vcodec = "libvpx-vp9"

    cmd.extend(["-c:v", vcodec])
    if vaapi_extra_args:
        cmd.extend(vaapi_extra_args)

    if encoder in ("x265_10bit", "x264_10bit", "svt_av1_10bit"):
        cmd.extend(["-pix_fmt", "yuv420p10le"])
    elif encoder == "x265_12bit":
        cmd.extend(["-pix_fmt", "yuv420p12le"])
    elif vcodec in ("libx264", "libx265"):
        cmd.extend(["-pix_fmt", "yuv420p"])

    # Quality / Bitrate
    if options.quality_mode == "bitrate":
        cmd.extend(["-b:v", f"{options.video_bitrate_kbps}k"])
    else:
        rf_val = f"{options.rf:g}"
        rf_int = str(max(1, min(51, int(round(options.rf)))))
        if vcodec in ("libx264", "libx265", "libsvtav1"):
            cmd.extend(["-crf", rf_val])
        elif vcodec in ("libvpx-vp9", "libvpx"):
            cmd.extend(["-crf", rf_val, "-b:v", "0"])
        elif vcodec.endswith("_nvenc"):
            cmd.extend(["-cq", rf_int])
        elif vcodec.endswith("_qsv"):
            cmd.extend(["-global_quality", rf_int])
        elif vcodec.endswith("_vaapi"):
            cmd.extend(["-rc_mode", "CQP", "-qp", rf_int])

    # Speed preset, tune, profile, level
    if vcodec in ("libx264", "libx265"):
        cmd.extend(["-preset", options.encoder_preset])
        if options.encoder_tune != "none":
            cmd.extend(["-tune", options.encoder_tune])
    elif vcodec == "libsvtav1":
        cmd.extend(["-preset", SVT_AV1_PRESET_MAP.get(options.encoder_preset, "6")])
    elif vcodec.endswith("_qsv"):
        qsv_ff_preset = {
            "ultrafast": "veryfast",
            "superfast": "veryfast",
            "veryfast": "veryfast",
            "faster": "faster",
            "fast": "fast",
            "medium": "medium",
            "slow": "slow",
            "slower": "slower",
            "veryslow": "veryslow",
            "placebo": "veryslow",
        }
        cmd.extend(["-preset", qsv_ff_preset.get(options.encoder_preset, "medium")])

    if options.encoder_profile != "auto" and vcodec in ("libx264", "libx265"):
        cmd.extend(["-profile:v", options.encoder_profile])
    if options.encoder_level != "auto" and vcodec in ("libx264", "libx265"):
        cmd.extend(["-level:v", options.encoder_level])
    if options.extra_encoder_opts.strip():
        if vcodec == "libx264":
            cmd.extend(["-x264-params", options.extra_encoder_opts.strip()])
        elif vcodec == "libx265":
            cmd.extend(["-x265-params", options.extra_encoder_opts.strip()])
        elif vcodec == "libsvtav1":
            cmd.extend(["-svtav1-params", options.extra_encoder_opts.strip()])

    # Video filter chain (crop -> deinterlace -> denoise -> sharpen -> scale -> rotate -> pad -> grayscale)
    vf_parts: list[str] = []

    if options.crop_mode == "custom" and any(
        (options.crop_top, options.crop_bottom, options.crop_left, options.crop_right)
    ):
        w_expr = f"iw-{options.crop_left + options.crop_right}"
        h_expr = f"ih-{options.crop_top + options.crop_bottom}"
        vf_parts.append(f"crop={w_expr}:{h_expr}:{options.crop_left}:{options.crop_top}")

    if options.deinterlace in ("yadif", "decomb"):
        mode = "1" if options.deinterlace_preset == "bob" else "0"
        vf_parts.append(f"yadif=mode={mode}")
    elif options.deinterlace == "bwdif":
        mode = "1" if options.deinterlace_preset == "bob" else "0"
        vf_parts.append(f"bwdif=mode={mode}")

    if options.denoise == "hqdn3d":
        strength = {"ultralight": "1.5:1.5:3:3", "light": "2:1.5:4:3", "medium": "4:3:6:4.5", "strong": "6:4.5:9:7"}
        vf_parts.append(f"hqdn3d={strength[options.denoise_preset]}")
    elif options.denoise == "nlmeans":
        strength = {"ultralight": "1.5", "light": "2.5", "medium": "4.0", "strong": "6.0"}
        vf_parts.append(f"nlmeans=s={strength[options.denoise_preset]}")

    if options.sharpen in ("unsharp", "lapsharp"):
        amount = {"ultralight": "0.3", "light": "0.6", "medium": "1.0", "strong": "1.5"}
        vf_parts.append(f"unsharp=5:5:{amount[options.sharpen]}:5:5:0.0")

    if options.deblock != "off":
        vf_parts.append("deblock")

    if options.max_resolution == "custom" and (options.custom_width or options.custom_height):
        w = options.custom_width or -2
        h = options.custom_height or -2
        if options.allow_upscaling:
            vf_parts.append(f"scale={w}:{h}:force_original_aspect_ratio=decrease:force_divisible_by=2")
        else:
            w_s = f"'min({w},iw)'" if isinstance(w, int) and w > 0 else "-2"
            h_s = f"'min({h},ih)'" if isinstance(h, int) and h > 0 else "-2"
            vf_parts.append(f"scale={w_s}:{h_s}:force_original_aspect_ratio=decrease:force_divisible_by=2")
    elif options.max_resolution in RESOLUTION_BOUNDS:
        max_w, max_h = RESOLUTION_BOUNDS[options.max_resolution]
        if options.allow_upscaling:
            vf_parts.append(f"scale={max_w}:{max_h}:force_original_aspect_ratio=decrease:force_divisible_by=2")
        else:
            vf_parts.append(
                f"scale='min({max_w},iw)':'min({max_h},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2"
            )

    if options.rotation == 90:
        vf_parts.append("transpose=1")
    elif options.rotation == 180:
        vf_parts.append("transpose=1,transpose=1")
    elif options.rotation == 270:
        vf_parts.append("transpose=2")
    if options.hflip:
        vf_parts.append("hflip")

    if options.pad_mode == "custom" and any(
        (options.pad_top, options.pad_bottom, options.pad_left, options.pad_right)
    ):
        pw = f"iw+{options.pad_left + options.pad_right}"
        ph = f"ih+{options.pad_top + options.pad_bottom}"
        vf_parts.append(f"pad={pw}:{ph}:{options.pad_left}:{options.pad_top}:black")

    if options.grayscale:
        vf_parts.append("hue=s=0")

    if use_vaapi:
        vf_parts.append("format=nv12,hwupload")
    elif use_qsv and platform.system() == "Linux":
        vf_parts.append("format=nv12,hwupload=extra_hw_frames=64")

    if vf_parts:
        cmd.extend(["-vf", ",".join(vf_parts)])

    # Framerate
    if options.framerate != "same":
        if options.framerate_mode == "cfr":
            cmd.extend(["-r", options.framerate, "-fps_mode", "cfr"])
        else:
            cmd.extend(["-fpsmax", options.framerate])
    elif options.framerate_mode == "cfr":
        cmd.extend(["-fps_mode", "cfr"])

    # Audio encoding
    mix_channels = {"mono": "1", "stereo": "2", "dpl2": "2", "5point1": "6", "6point1": "7", "7point1": "8"}
    ff_audio_codecs = {
        "av_aac": "aac",
        "ac3": "ac3",
        "eac3": "eac3",
        "opus": "libopus",
        "vorbis": "libvorbis",
        "mp3": "libmp3lame",
        "flac16": "flac",
        "flac24": "flac",
    }

    if options.audio_tracks:
        for out_idx, t in enumerate(options.audio_tracks):
            if t.codec.startswith("copy"):
                cmd.extend([f"-c:a:{out_idx}", "copy"])
            else:
                ac = ff_audio_codecs.get(t.codec, "aac")
                cmd.extend([f"-c:a:{out_idx}", ac])
                if ac != "flac":
                    cmd.extend([f"-b:a:{out_idx}", f"{t.bitrate}k"])
                if t.mixdown in mix_channels:
                    cmd.extend([f"-ac:a:{out_idx}", mix_channels[t.mixdown]])
                if t.samplerate != "auto":
                    cmd.extend([f"-ar:a:{out_idx}", str(int(float(t.samplerate) * 1000))])
                if t.gain != 0:
                    cmd.extend([f"-filter:a:{out_idx}", f"volume={t.gain:g}dB"])
            if t.name.strip():
                cmd.extend([f"-metadata:s:a:{out_idx}", f"title={t.name.strip()}"])
    else:
        if options.audio_mode == "copy":
            cmd.extend(["-c:a", "copy"])
        else:
            audio_defaults = {
                "aac_128": ("aac", "128k", "2"),
                "aac_192": ("aac", "192k", "2"),
                "opus_128": ("libopus", "128k", "2"),
                "ac3_384": ("ac3", "384k", "6"),
            }
            ac, br, default_ch = audio_defaults[options.audio_mode]
            ch = mix_channels.get(options.audio_mixdown, default_ch)
            cmd.extend(["-c:a", ac, "-b:a", br, "-ac", ch])
            if options.audio_samplerate != "auto":
                cmd.extend(["-ar", str(int(float(options.audio_samplerate) * 1000))])
            if options.audio_gain != 0:
                cmd.extend(["-af", f"volume={options.audio_gain:g}dB"])

    # Subtitles codec
    if options.subtitle_mode in ("all", "custom") or srt_path:
        if options.container == "mp4":
            cmd.extend(["-c:s", "mov_text"])
        else:
            cmd.extend(["-c:s", "copy"])

    # MP4 faststart
    if options.container == "mp4" and options.web_optimized:
        cmd.extend(["-movflags", "+faststart"])

    cmd.append(str(output_path))
    return cmd


def parse_handbrake_progress(line: str) -> dict[str, Any] | None:
    """Parse a single HandBrakeCLI stdout progress line."""
    match = _HB_PROGRESS_RE.search(line)
    if not match:
        return None
    percent = min(100.0, max(0.0, float(match.group("percent"))))
    result: dict[str, Any] = {
        "percent": round(percent, 2),
        "task": match.group("task"),
    }
    if match.group("fps"):
        result["fps"] = round(float(match.group("fps")), 1)
    if match.group("avg_fps"):
        result["avg_fps"] = round(float(match.group("avg_fps")), 1)
    if match.group("eta"):
        result["eta"] = match.group("eta").strip()
    return result


def format_eta_seconds(seconds: float | None) -> str | None:
    """Format remaining seconds as HHhMMmSSs matching HandBrakeCLI style."""
    if seconds is None or seconds < 0 or seconds > 86400 * 30:
        return None
    total = int(seconds)
    hours, rem = divmod(total, 3600)
    minutes, secs = divmod(rem, 60)
    return f"{hours:02d}h{minutes:02d}m{secs:02d}s"


def parse_ffmpeg_progress_block(block: dict[str, str], duration_sec: float | None) -> dict[str, Any] | None:
    """Convert an FFmpeg -progress key/value snapshot into unified progress dict."""
    out_time_us = block.get("out_time_us") or block.get("out_time_ms")
    if not out_time_us or out_time_us == "N/A":
        return None
    try:
        encoded_sec = int(out_time_us) / 1_000_000.0
    except ValueError:
        return None

    percent = 0.0
    if duration_sec and duration_sec > 0:
        percent = min(99.9, max(0.0, (encoded_sec / duration_sec) * 100.0))

    fps = None
    if block.get("fps"):
        try:
            fps = round(float(block["fps"]), 1)
        except ValueError:
            pass

    eta = None
    speed_raw = (block.get("speed") or "").rstrip("x").strip()
    try:
        speed = float(speed_raw)
        if speed > 0 and duration_sec and duration_sec > encoded_sec:
            eta = format_eta_seconds((duration_sec - encoded_sec) / speed)
    except ValueError:
        pass

    return {
        "percent": round(percent, 2),
        "fps": fps,
        "avg_fps": fps,
        "eta": eta,
        "task": "1 of 1",
    }
