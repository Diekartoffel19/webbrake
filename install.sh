#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVICE_NAME="webbrake"
PORT="${PORT:-8080}"
MEDIA_ROOT="${MEDIA_ROOT:-/media}"

if [[ "${EUID}" -ne 0 ]]; then
  echo "Bitte als root ausführen (z. B.: sudo bash install.sh)"
  exit 1
fi

echo "==> [1/5] Installiere Systempakete (handbrake-cli, ffmpeg, python3)..."
apt-get update -y
apt-get install -y --no-install-recommends \
  handbrake-cli \
  ffmpeg \
  python3 \
  python3-venv \
  python3-pip \
  git \
  ca-certificates

# Optional: Intel QuickSync / VAAPI Treiber (best-effort, falls Intel iGPU durchgereicht wird)
apt-get install -y --no-install-recommends vainfo 2>/dev/null || true
apt-get install -y --no-install-recommends intel-media-va-driver-non-free 2>/dev/null || \
  apt-get install -y --no-install-recommends intel-media-va-driver 2>/dev/null || true

echo "==> [2/5] Prüfe Medienverzeichnis (${MEDIA_ROOT})..."
mkdir -p "${MEDIA_ROOT}"
mkdir -p "${APP_DIR}/data"

echo "==> [3/5] Erstelle Python Virtual Environment..."
python3 -m venv "${APP_DIR}/.venv"
"${APP_DIR}/.venv/bin/pip" install --upgrade pip
"${APP_DIR}/.venv/bin/pip" install -r "${APP_DIR}/requirements.txt"

echo "==> [4/5] Erstelle .env Konfiguration..."
if [[ ! -f "${APP_DIR}/.env" ]]; then
  cp "${APP_DIR}/.env.example" "${APP_DIR}/.env"
  sed -i "s|^PORT=.*|PORT=${PORT}|" "${APP_DIR}/.env"
  sed -i "s|^MEDIA_ROOT=.*|MEDIA_ROOT=${MEDIA_ROOT}|" "${APP_DIR}/.env"
  sed -i "s|^OUTPUT_ROOT=.*|OUTPUT_ROOT=${MEDIA_ROOT}/compressed|" "${APP_DIR}/.env"
fi

echo "==> [5/5] Richte systemd-Service (${SERVICE_NAME}) ein..."
cat > "/etc/systemd/system/${SERVICE_NAME}.service" <<EOF
[Unit]
Description=WebBrake - HandBrake Web UI für Server-Videos
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${APP_DIR}
EnvironmentFile=-${APP_DIR}/.env
ExecStart=${APP_DIR}/.venv/bin/uvicorn app.main:app --host 0.0.0.0 --port ${PORT}
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now "${SERVICE_NAME}"

IP_ADDR="$(hostname -I 2>/dev/null | awk '{print $1}')"
IP_ADDR="${IP_ADDR:-<CONTAINER-IP>}"

echo ""
echo "============================================================"
echo " WebBrake wurde erfolgreich installiert und gestartet!"
echo " Web-Oberfläche: http://${IP_ADDR}:${PORT}"
echo " Medien-Ordner:  ${MEDIA_ROOT}"
echo " Service-Status: systemctl status ${SERVICE_NAME}"
echo " Logs ansehen:   journalctl -u ${SERVICE_NAME} -f"
echo "============================================================"
