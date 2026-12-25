"""Self-update helper using Git (GitHub) and systemd/supervisor restart."""

from __future__ import annotations

import json
import os
import platform
import shutil
import signal
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Callable

from app.config import BASE_DIR, config

_UPDATE_LOCK = threading.Lock()
BOOT_ID: str = uuid.uuid4().hex[:10]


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


def has_uncommitted_tracked_changes() -> bool:
    """Return True if tracked files in the repository have local modifications."""
    if not _is_git_repo():
        return False
    proc = _run_git(["status", "--porcelain", "--untracked-files=no"])
    return proc.returncode == 0 and bool(proc.stdout.strip())


def _last_update_file() -> Path:
    return config.data_dir / "last_update.json"


def get_last_installed_update() -> dict[str, Any] | None:
    """Read metadata of the most recently completed update across service restarts."""
    path = _last_update_file()
    if not path.exists():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except (OSError, json.JSONDecodeError):
        return None


def _save_last_installed_update(record: dict[str, Any]) -> None:
    try:
        config.data_dir.mkdir(parents=True, exist_ok=True)
        _last_update_file().write_text(
            json.dumps(record, indent=2, ensure_ascii=False),
            encoding="utf-8",
        )
    except OSError:
        pass


def get_update_status(*, fetch: bool = False) -> dict[str, Any]:
    """Return local git version and optionally check GitHub remote for new commits."""
    base_info: dict[str, Any] = {
        "boot_id": BOOT_ID,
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
        "last_installed_update": get_last_installed_update(),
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


def apply_update(*, trigger_restart: bool = True, source: str = "manual") -> dict[str, Any]:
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
        after_msg = _run_git(["log", "-1", "--format=%s"]).stdout.strip()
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

        completed_at = time.time()
        if updated:
            _save_last_installed_update(
                {
                    "before_commit": before_hash,
                    "after_commit": after_hash,
                    "after_message": after_msg,
                    "changed_files_count": len(changed_files),
                    "deps_updated": deps_updated,
                    "source": source,
                    "completed_at": completed_at,
                }
            )

        restarting = bool(updated and trigger_restart)
        if restarting:
            _schedule_restart(delay_sec=1.2)

        return {
            "boot_id": BOOT_ID,
            "updated": updated,
            "before_commit": before_hash,
            "after_commit": after_hash,
            "after_message": after_msg,
            "changed_files": changed_files,
            "deps_updated": deps_updated,
            "restarting": restarting,
            "completed_at": completed_at if updated else None,
            "message": (
                f"Update von {before_hash} auf {after_hash} installiert. Server startet neu..."
                if updated
                else f"Bereits auf dem neuesten Stand ({after_hash})."
            ),
        }
    finally:
        _UPDATE_LOCK.release()


class AutoUpdateManager:
    """Periodic background GitHub update checker that safely installs updates when queue is idle."""

    def __init__(
        self,
        *,
        try_acquire_idle_fn: Callable[[], bool],
        release_idle_fn: Callable[[], None],
        is_busy_fn: Callable[[], bool],
        broadcast_fn: Callable[[str, dict[str, Any]], None] | None = None,
    ) -> None:
        self._try_acquire_idle = try_acquire_idle_fn
        self._release_idle = release_idle_fn
        self._is_busy = is_busy_fn
        self._broadcast = broadcast_fn

        self._lock = threading.Lock()
        self._wakeup = threading.Event()
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None

        self.last_checked_at: float | None = None
        self.last_auto_update_at: float | None = None
        self.last_error: str | None = None
        self.note: str | None = None
        self.pending_idle_update: bool = False
        self._failed_remote_commit: str | None = None
        self._next_fetch_due: float = 0.0

    def start(self, *, initial_delay_sec: float = 12.0) -> None:
        with self._lock:
            if self._thread and self._thread.is_alive():
                return
            self._stop_event.clear()
            self._wakeup.clear()
            self._next_fetch_due = time.time() + initial_delay_sec
            self._thread = threading.Thread(
                target=self._loop,
                args=(initial_delay_sec,),
                name="webbrake-auto-updater",
                daemon=True,
            )
            self._thread.start()

    def stop(self) -> None:
        self._stop_event.set()
        self._wakeup.set()
        with self._lock:
            thread = self._thread
            self._thread = None
        if thread and thread.is_alive():
            thread.join(timeout=2.0)

    def notify_settings_changed(self) -> None:
        """Wake background loop immediately when auto-update settings change."""
        self._next_fetch_due = 0.0
        self._failed_remote_commit = None
        self._wakeup.set()

    def notify_queue_idle(self) -> None:
        """Trigger immediate installation if an update was deferred while jobs were running."""
        if self.pending_idle_update and config.auto_update_enabled:
            self._wakeup.set()

    def get_state_dict(self) -> dict[str, Any]:
        return {
            "enabled": config.auto_update_enabled,
            "interval_minutes": config.auto_update_interval_minutes,
            "last_checked_at": self.last_checked_at,
            "last_auto_update_at": self.last_auto_update_at,
            "pending_idle_update": self.pending_idle_update,
            "last_error": self.last_error,
            "note": self.note,
        }

    def _emit(self, payload: dict[str, Any]) -> None:
        if self._broadcast:
            try:
                self._broadcast("update_event", payload)
            except Exception:
                pass

    def run_check_cycle(self, *, fetch_remote: bool = True, trigger_restart: bool = True) -> dict[str, Any]:
        """Run one check-and-apply cycle. Safe to call directly in unit tests."""
        if not config.auto_update_enabled:
            self.pending_idle_update = False
            self.note = "Auto-Update deaktiviert"
            return {"action": "disabled", **self.get_state_dict()}

        status = get_update_status(fetch=fetch_remote)
        if fetch_remote:
            self.last_checked_at = time.time()

        if status.get("error"):
            self.last_error = status["error"]
            return {"action": "check_error", "status": status, **self.get_state_dict()}

        self.last_error = None

        if not status.get("can_self_update"):
            self.pending_idle_update = False
            self.note = "Auto-Update im Docker-Modus nicht aktiv"
            return {"action": "unsupported", "status": status, **self.get_state_dict()}

        if not status.get("update_available"):
            self.pending_idle_update = False
            self._failed_remote_commit = None
            self.note = "Aktuell"
            return {"action": "up_to_date", "status": status, **self.get_state_dict()}

        remote_commit = status.get("remote_commit")
        if remote_commit and remote_commit == self._failed_remote_commit and not fetch_remote:
            return {"action": "cooldown", "status": status, **self.get_state_dict()}

        if has_uncommitted_tracked_changes():
            self.pending_idle_update = False
            self.note = "Übersprungen: Lokale Git-Änderungen im Arbeitsverzeichnis"
            return {"action": "dirty_worktree", "status": status, **self.get_state_dict()}

        # Check if queue is completely idle and atomically pause job dispatching during pull
        if self._is_busy() or not self._try_acquire_idle():
            was_pending = self.pending_idle_update
            self.pending_idle_update = True
            self.note = (
                f"Update ({status.get('commits_behind', 1)} Commit(s) → {remote_commit}) bereit — "
                "warte auf Abschluss laufender Kodierungen"
            )
            if not was_pending:
                self._emit(
                    {
                        "state": "waiting_for_idle",
                        "remote_commit": remote_commit,
                        "commits_behind": status.get("commits_behind", 1),
                        "message": self.note,
                    }
                )
            return {"action": "deferred_busy", "status": status, **self.get_state_dict()}

        restarting = False
        try:
            self._emit(
                {
                    "state": "downloading",
                    "boot_id": BOOT_ID,
                    "before_commit": status.get("local_commit"),
                    "remote_commit": remote_commit,
                    "message": f"Auto-Update lädt Version {remote_commit} herunter...",
                }
            )
            res = apply_update(trigger_restart=trigger_restart, source="auto")
            restarting = bool(res.get("restarting"))
            self.pending_idle_update = False
            self._failed_remote_commit = None
            self.last_auto_update_at = time.time()
            self.note = res.get("message")
            if res.get("updated"):
                self._emit(
                    {
                        "state": "restarting" if restarting else "updated",
                        "boot_id": BOOT_ID,
                        "before_commit": res.get("before_commit"),
                        "after_commit": res.get("after_commit"),
                        "after_message": res.get("after_message"),
                        "restarting": restarting,
                        "source": "auto",
                        "message": f"Auto-Update auf Version {res.get('after_commit')} installiert. Starte neu...",
                    }
                )
            return {"action": "updated", "result": res, **self.get_state_dict()}
        except Exception as exc:
            self._failed_remote_commit = remote_commit
            self.last_error = str(exc)
            self.note = f"Auto-Update fehlgeschlagen: {exc}"
            return {"action": "apply_error", "error": str(exc), **self.get_state_dict()}
        finally:
            if not restarting:
                self._release_idle()

    def _loop(self, initial_delay_sec: float) -> None:
        if self._stop_event.wait(timeout=max(0.0, initial_delay_sec)):
            return

        while not self._stop_event.is_set():
            now = time.time()
            interval_sec = max(60.0, float(config.auto_update_interval_minutes) * 60.0)

            if config.auto_update_enabled:
                should_fetch = now >= self._next_fetch_due
                if should_fetch or (self.pending_idle_update and not self._is_busy()):
                    if should_fetch:
                        self._next_fetch_due = time.time() + interval_sec
                    self.run_check_cycle(fetch_remote=should_fetch, trigger_restart=True)

            wait_sec = 30.0
            if config.auto_update_enabled:
                remaining = max(5.0, self._next_fetch_due - time.time())
                wait_sec = min(remaining, 15.0 if self.pending_idle_update else 60.0)

            self._wakeup.wait(timeout=wait_sec)
            self._wakeup.clear()
