"""Configuration management with environment defaults and persistent JSON overrides."""

from __future__ import annotations

import json
import os
import platform
from pathlib import Path
from typing import Any

from dotenv import load_dotenv

BASE_DIR = Path(__file__).resolve().parent.parent
load_dotenv(BASE_DIR / ".env")


def _default_media_root() -> str:
    env_val = os.getenv("MEDIA_ROOT", "").strip()
    if env_val:
        return env_val
    if platform.system() != "Windows":
        if Path("/media").exists():
            return "/media"
        if Path("/mnt").exists():
            return "/mnt"
        return "/"
    return str(Path.home())


def _default_output_root(media_root: str) -> str:
    env_val = os.getenv("OUTPUT_ROOT", "").strip()
    if env_val:
        return env_val
    return str(Path(media_root) / "compressed")


def _parse_env_bool(name: str, default: bool) -> bool:
    raw = os.getenv(name, "").strip().lower()
    if not raw:
        return default
    if raw in ("1", "true", "yes", "on"):
        return True
    if raw in ("0", "false", "no", "off"):
        return False
    return default


class AppConfig:
    """Runtime configuration backed by environment variables and data/settings.json."""

    def __init__(self) -> None:
        self.host: str = os.getenv("HOST", "0.0.0.0")
        self.port: int = int(os.getenv("PORT", "8080"))
        data_dir_env = os.getenv("DATA_DIR", str(BASE_DIR / "data"))
        self.data_dir: Path = Path(data_dir_env).resolve()
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.thumbs_dir: Path = self.data_dir / "thumbs"
        self.thumbs_dir.mkdir(parents=True, exist_ok=True)
        self.db_path: Path = self.data_dir / "webbrake.db"
        self.settings_path: Path = self.data_dir / "settings.json"

        self.handbrake_bin: str = os.getenv("HANDBRAKE_BIN", "").strip()
        self.ffmpeg_bin: str = os.getenv("FFMPEG_BIN", "").strip()
        self.ffprobe_bin: str = os.getenv("FFPROBE_BIN", "").strip()

        default_media = _default_media_root()
        self.media_root: Path = Path(default_media).resolve()
        self.output_root: Path = Path(_default_output_root(default_media)).resolve()
        self.max_concurrent_jobs: int = max(1, min(8, int(os.getenv("MAX_CONCURRENT_JOBS", "1"))))
        self.default_engine: str = os.getenv("DEFAULT_ENGINE", "auto")
        self.auto_update_enabled: bool = _parse_env_bool("AUTO_UPDATE", True)
        self.auto_update_interval_minutes: int = max(
            5, min(1440, int(os.getenv("AUTO_UPDATE_INTERVAL_MINUTES", "15")))
        )

        self._load_persisted()

    def _load_persisted(self) -> None:
        if not self.settings_path.exists():
            return
        try:
            data = json.loads(self.settings_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return

        if isinstance(data.get("media_root"), str) and data["media_root"].strip():
            candidate = Path(data["media_root"]).expanduser().resolve()
            if candidate.exists() and candidate.is_dir():
                self.media_root = candidate
        if isinstance(data.get("output_root"), str) and data["output_root"].strip():
            self.output_root = Path(data["output_root"]).expanduser().resolve()
        if isinstance(data.get("max_concurrent_jobs"), int):
            self.max_concurrent_jobs = max(1, min(8, data["max_concurrent_jobs"]))
        if data.get("default_engine") in ("auto", "handbrake", "ffmpeg"):
            self.default_engine = data["default_engine"]
        if isinstance(data.get("auto_update_enabled"), bool):
            self.auto_update_enabled = data["auto_update_enabled"]
        if isinstance(data.get("auto_update_interval_minutes"), int):
            self.auto_update_interval_minutes = max(5, min(1440, data["auto_update_interval_minutes"]))

    def save_settings(
        self,
        *,
        media_root: str | None = None,
        output_root: str | None = None,
        max_concurrent_jobs: int | None = None,
        default_engine: str | None = None,
        auto_update_enabled: bool | None = None,
        auto_update_interval_minutes: int | None = None,
    ) -> dict[str, Any]:
        if media_root is not None:
            candidate = Path(media_root).expanduser().resolve()
            if not candidate.exists() or not candidate.is_dir():
                raise ValueError(f"Verzeichnis existiert nicht: {candidate}")
            self.media_root = candidate
        if output_root is not None and output_root.strip():
            self.output_root = Path(output_root).expanduser().resolve()
        if max_concurrent_jobs is not None:
            self.max_concurrent_jobs = max(1, min(8, int(max_concurrent_jobs)))
        if default_engine is not None:
            if default_engine not in ("auto", "handbrake", "ffmpeg"):
                raise ValueError("Ungültige Engine. Erlaubt: auto, handbrake, ffmpeg")
            self.default_engine = default_engine
        if auto_update_enabled is not None:
            self.auto_update_enabled = bool(auto_update_enabled)
        if auto_update_interval_minutes is not None:
            self.auto_update_interval_minutes = max(5, min(1440, int(auto_update_interval_minutes)))

        payload = self.to_dict()
        self.settings_path.write_text(
            json.dumps(payload, indent=2, ensure_ascii=False),
            encoding="utf-8",
        )
        return payload

    def to_dict(self) -> dict[str, Any]:
        return {
            "media_root": str(self.media_root),
            "output_root": str(self.output_root),
            "max_concurrent_jobs": self.max_concurrent_jobs,
            "default_engine": self.default_engine,
            "auto_update_enabled": self.auto_update_enabled,
            "auto_update_interval_minutes": self.auto_update_interval_minutes,
        }


config = AppConfig()
