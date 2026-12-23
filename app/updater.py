"""Self-update helper using Git (GitHub) and systemd/supervisor restart."""

from __future__ import annotations

import os
import platform
import shutil
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

from app.config import BASE_DIR

_UPDATE_LOCK = threading.Lock()


def _run_git(args: list[str], *, timeout: int = 20) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", *args],
        cwd=str(BASE_DIR),
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )


def _is_git_repo() -> bool:
    return (BASE_DIR / ".git").exists() and shutil.which("git") is not None


def _is_systemd_service() -> bool:
    if platform.system() != "Linux":
        return False
    if not shutil.which("systemctl"):
        return False
    return Path("/etc/systemd/system/webbrake.service").exists()


def _is_docker() -> bool:
    return Path("/.dockerenv").exists()


def get_update_status(*, fetch: bool = False) -> dict[str, Any]:
    """Return local git version and optionally check GitHub remote for new commits."""
    base_info: dict[str, Any] = {
        "is_git_repo": False,
        "can_self_update": False,
        "restart_mode": "systemd" if _is_systemd_service() else ("docker" if _is_docker() else "process"),
        "branch": None,
        "local_commit": None,
        "local_message": None,
        "local_date": None,
        "remote_commit": None,
        "commits_behind": 0,
        "update_available": False,
        "incoming_commits": [],
        "error": None,
    }

    if not _is_git_repo():
        base_info["error"] = "Kein Git-Repository gefunden (Update nur bei Git-Installation möglich)."
        return base_info

    base_info["is_git_repo"] = True
    base_info["can_self_update"] = not _is_docker()

    branch_proc = _run_git(["rev-parse", "--abbrev-ref", "HEAD"])
    branch = branch_proc.stdout.strip() or "main"
    base_info["branch"] = branch

    head_proc = _run_git(["log", "-1", "--format=%h|%s|%ci"])
    if head_proc.returncode == 0 and head_proc.stdout.strip():
        parts = head_proc.stdout.strip().split("|", 2)
        base_info["local_commit"] = parts[0] if len(parts) > 0 else None
        base_info["local_message"] = parts[1] if len(parts) > 1 else None
        base_info["local_date"] = parts[2] if len(parts) > 2 else None

    if fetch:
        fetch_proc = _run_git(["fetch", "--quiet", "origin", branch], timeout=25)
        if fetch_proc.returncode != 0:
            err = (fetch_proc.stderr or fetch_proc.stdout or "").strip()
            base_info["error"] = f"GitHub-Prüfung fehlgeschlagen: {err or 'Keine Verbindung'}"
            return base_info

    remote_ref = f"origin/{branch}"
    remote_proc = _run_git(["rev-parse", "--short", remote_ref])
    if remote_proc.returncode == 0 and remote_proc.stdout.strip():
        base_info["remote_commit"] = remote_proc.stdout.strip()

        count_proc = _run_git(["rev-list", "--count", f"HEAD..{remote_ref}"])
        if count_proc.returncode == 0 and count_proc.stdout.strip().isdigit():
            behind = int(count_proc.stdout.strip())
            base_info["commits_behind"] = behind
            base_info["update_available"] = behind > 0

        if base_info["commits_behind"] > 0:
            log_proc = _run_git(["log", "--format=%h %s", "-n", "10", f"HEAD..{remote_ref}"])
            if log_proc.returncode == 0:
                base_info["incoming_commits"] = [
                    line.strip() for line in log_proc.stdout.splitlines() if line.strip()
                ]

    return base_info


def _schedule_restart(delay_sec: float = 1.2) -> None:
    """Restart the webbrake service after a short delay so HTTP response can complete."""

    def _do_restart() -> None:
        time.sleep(delay_sec)
        if _is_systemd_service():
            subprocess.Popen(
                ["systemctl", "restart", "webbrake"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        else:
            try:
                os.kill(os.getpid(), signal.SIGTERM)
            except OSError:
                pass

    threading.Thread(target=_do_restart, name="webbrake-restart", daemon=True).start()


def apply_update(*, trigger_restart: bool = True) -> dict[str, Any]:
    """Pull latest changes from GitHub, update pip dependencies if needed, and restart."""
    if not _is_git_repo():
        raise RuntimeError("Kein Git-Repository gefunden.")
    if _is_docker():
        raise RuntimeError(
            "Im Docker-Container bitte per `docker compose pull && docker compose up -d --build` updaten."
        )

    if not _UPDATE_LOCK.acquire(blocking=False):
        raise RuntimeError("Ein Update läuft bereits.")

    try:
        before_hash = _run_git(["rev-parse", "--short", "HEAD"]).stdout.strip()
        branch = _run_git(["rev-parse", "--abbrev-ref", "HEAD"]).stdout.strip() or "main"

        fetch_proc = _run_git(["fetch", "origin", branch], timeout=30)
        if fetch_proc.returncode != 0:
            raise RuntimeError(f"git fetch fehlgeschlagen: {(fetch_proc.stderr or '').strip()}")

        # Check if requirements.txt will change
        diff_proc = _run_git(["diff", "--name-only", f"HEAD..origin/{branch}"])
        changed_files = [f.strip() for f in diff_proc.stdout.splitlines() if f.strip()]

        pull_proc = _run_git(["pull", "--ff-only", "origin", branch], timeout=30)
        if pull_proc.returncode != 0:
            err = (pull_proc.stderr or pull_proc.stdout or "").strip()
            raise RuntimeError(f"git pull fehlgeschlagen (lokale Änderungen?): {err}")

        after_hash = _run_git(["rev-parse", "--short", "HEAD"]).stdout.strip()
        updated = before_hash != after_hash

        deps_updated = False
        if updated and "requirements.txt" in changed_files:
            pip_proc = subprocess.run(
                [sys.executable, "-m", "pip", "install", "-q", "-r", str(BASE_DIR / "requirements.txt")],
                cwd=str(BASE_DIR),
                capture_output=True,
                text=True,
                timeout=120,
                check=False,
            )
            if pip_proc.returncode != 0:
                raise RuntimeError(f"pip install fehlgeschlagen: {(pip_proc.stderr or '').strip()}")
            deps_updated = True

        restarting = bool(updated and trigger_restart)
        if restarting:
            _schedule_restart(delay_sec=1.2)

        return {
            "updated": updated,
            "before_commit": before_hash,
            "after_commit": after_hash,
            "changed_files": changed_files,
            "deps_updated": deps_updated,
            "restarting": restarting,
            "message": (
                f"Update von {before_hash} auf {after_hash} installiert. Server startet neu..."
                if updated
                else f"Bereits auf dem neuesten Stand ({after_hash})."
            ),
        }
    finally:
        _UPDATE_LOCK.release()
