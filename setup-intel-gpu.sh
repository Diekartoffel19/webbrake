#!/usr/bin/env bash
set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
  echo "Bitte als root im Proxmox LXC ausführen: sudo bash setup-intel-gpu.sh"
  exit 1
fi

echo "==> [1/3] Prüfe GPU-Passthrough (/dev/dri/renderD128)..."
if [[ ! -e /dev/dri/renderD128 ]]; then
  echo ""
  echo "FEHLER: /dev/dri/renderD128 fehlt im Container!"
  echo "Bitte zuerst auf dem PROXMOX HOST folgendes ausführen (CTID ersetzen):"
  echo ""
  echo "  # In /etc/pve/lxc/<CTID>.conf ergänzen (oder Proxmox UI -> Ressourcen -> Gerät):"
  echo "  dev0: /dev/dri/card0,gid=44"
  echo "  dev1: /dev/dri/renderD128,gid=104"
  echo ""
  echo "Danach Container neu starten (pct reboot <CTID>) und dieses Skript erneut ausführen."
  exit 1
fi

echo "OK: /dev/dri/renderD128 gefunden."

echo "==> [2/3] Installiere Intel QuickSync / VAAPI Treiber..."
apt-get update -y
apt-get install -y --no-install-recommends vainfo || true

# Bevorzuge non-free Treiber (volle Intel H.265/HEVC/AV1 HuC/GuC-Unterstützung), sonst freier Treiber
if ! apt-get install -y --no-install-recommends intel-media-va-driver-non-free 2>/dev/null; then
  echo "Hinweis: non-free Repo nicht aktiv — installiere intel-media-va-driver (empfohlen: non-free in /etc/apt/sources.list aktivieren)."
  apt-get install -y --no-install-recommends intel-media-va-driver || true
fi

# Für ältere Intel-CPUs (Gen 4-7) & QSV-Runtime (best-effort)
apt-get install -y --no-install-recommends i965-va-driver 2>/dev/null || true
apt-get install -y --no-install-recommends libvpl2 2>/dev/null || apt-get install -y --no-install-recommends libmfx1 2>/dev/null || true

echo "==> [3/3] Prüfe Intel Hardware-Encoding mit vainfo..."
if command -v vainfo >/dev/null 2>&1; then
  vainfo --display drm --device /dev/dri/renderD128 2>&1 | grep -E "Driver version|VAProfile(H264|HEVC|AV1).*EncSlice" || true
fi

if systemctl is-active --quiet webbrake 2>/dev/null; then
  systemctl restart webbrake
  echo "==> WebBrake-Service neu gestartet."
fi

echo ""
echo "Fertig! Tipp für WebBrake auf Linux/Proxmox:"
echo "  Nutze 'H.265 (VAAPI)' oder 'H.264 (VAAPI)' (oder 'Intel QSV') — beide nutzen"
echo "  auf deinem Intel Mini-PC exakt denselben QuickSync-Hardware-Chip!"
