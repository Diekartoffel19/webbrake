#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVICE_NAME="webbrake"

cd "${APP_DIR}"
echo "==> Hole neueste Änderungen von Git..."
git pull --ff-only

echo "==> Aktualisiere Python-Abhängigkeiten..."
"${APP_DIR}/.venv/bin/pip" install -r "${APP_DIR}/requirements.txt"

echo "==> Starte ${SERVICE_NAME} neu..."
systemctl restart "${SERVICE_NAME}"
systemctl status "${SERVICE_NAME}" --no-pager
