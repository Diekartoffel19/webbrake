#!/usr/bin/env bash
set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
  echo "Bitte als root im Proxmox LXC ausführen: sudo bash setup-intel-gpu.sh"
  exit 1
fi

echo "==> [1/4] Prüfe GPU-Passthrough (/dev/dri/renderD128)..."
if [[ ! -e /dev/dri/renderD128 ]]; then
  echo ""
  echo "FEHLER: /dev/dri/renderD128 fehlt im Container!"
  echo "Bitte zuerst auf dem PROXMOX HOST in /etc/pve/lxc/<ID>.conf eintragen:"
  echo "  dev0: /dev/dri/renderD128,mode=0666"
  echo "  dev1: /dev/dri/card0,mode=0666   # (oder card1 je nach ls -la /dev/dri)"
  echo "Danach Container neu starten: pct reboot <ID>"
  exit 1
fi
chmod 666 /dev/dri/renderD* /dev/dri/card* 2>/dev/null || true
echo "OK: /dev/dri/renderD128 gefunden."

echo "==> [2/4] Aktiviere Debian non-free Repository (für Intel Hardware-Encoder Shader)..."
python3 - <<'PY'
from pathlib import Path

deb822 = Path("/etc/apt/sources.list.d/debian.sources")
if deb822.exists():
    lines = deb822.read_text(encoding="utf-8").splitlines()
    out = []
    changed = False
    for line in lines:
        if line.startswith("Components:"):
            parts = line.split(":", 1)[1].split()
            for comp in ("contrib", "non-free", "non-free-firmware"):
                if comp not in parts:
                    parts.append(comp)
                    changed = True
            out.append("Components: " + " ".join(parts))
        else:
            out.append(line)
    if changed:
        deb822.write_text("\n".join(out) + "\n", encoding="utf-8")
        print("debian.sources um contrib non-free ergänzt.")

slist = Path("/etc/apt/sources.list")
if slist.exists():
    lines = slist.read_text(encoding="utf-8").splitlines()
    out = []
    changed = False
    for line in lines:
        stripped = line.strip()
        if stripped.startswith(("deb ", "deb-src ")) and "debian.org" in stripped:
            parts = stripped.split()
            needed = ["contrib", "non-free"]
            if any(rel in parts for rel in ("bookworm", "bookworm-updates", "bookworm-security", "trixie", "trixie-updates", "trixie-security", "sid")):
                needed.append("non-free-firmware")
            for comp in needed:
                if comp not in parts:
                    parts.append(comp)
                    changed = True
            out.append(" ".join(parts))
        else:
            out.append(line)
    if changed:
        slist.write_text("\n".join(out) + "\n", encoding="utf-8")
        print("sources.list um contrib non-free ergänzt.")
PY

echo "==> [3/4] Installiere Intel QuickSync / VAAPI non-free Shader-Treiber..."
apt-get update -y
apt-get install -y --no-install-recommends vainfo libva2 libva-drm2 || true

if apt-get install -y --no-install-recommends intel-media-va-driver-non-free; then
  echo "✓ intel-media-va-driver-non-free installiert!"
else
  apt-get install -y --no-install-recommends intel-media-va-driver || true
fi

# Fallback-Treiber für Intel Gen 8 / Gen 9 / Gen 9.5 (z. B. UHD 630 Comet Lake) inkl. EU-Shader
apt-get install -y --no-install-recommends i965-va-driver-shaders 2>/dev/null || \
  apt-get install -y --no-install-recommends i965-va-driver 2>/dev/null || true

# Optionale QSV-Bibliotheken
apt-get install -y --no-install-recommends libmfx-gen1.2 2>/dev/null || true
apt-get install -y --no-install-recommends libmfx1 2>/dev/null || true
apt-get install -y --no-install-recommends libvpl2 2>/dev/null || true

echo "==> [4/4] Teste echtes Intel Hardware-Encoding auf /dev/dri/renderD128..."
if command -v vainfo >/dev/null 2>&1; then
  vainfo --display drm --device /dev/dri/renderD128 2>&1 | grep -E "Driver version|VAProfile(H264|HEVC|AV1).*EncSlice" || true
fi

if command -v ffmpeg >/dev/null 2>&1; then
  echo ""
  if ffmpeg -hide_banner -v error \
      -init_hw_device vaapi=va:/dev/dri/renderD128 -filter_hw_device va \
      -f lavfi -i testsrc=duration=0.2:size=640x360:rate=24 \
      -vf "format=nv12,hwupload" -c:v hevc_vaapi -rc_mode CQP -qp 24 -f null - 2>&1; then
    echo "✓ Intel H.265/HEVC Hardware-Encoding (iHD) funktioniert!"
  elif LIBVA_DRIVER_NAME=i965 ffmpeg -hide_banner -v error \
      -init_hw_device vaapi=va:/dev/dri/renderD128 -filter_hw_device va \
      -f lavfi -i testsrc=duration=0.2:size=640x360:rate=24 \
      -vf "format=nv12,hwupload" -c:v hevc_vaapi -rc_mode CQP -qp 24 -f null - 2>&1; then
    echo "✓ Intel H.265/HEVC Hardware-Encoding (i965) funktioniert!"
  else
    echo "⚠ H.265 VAAPI Test fehlgeschlagen."
  fi

  if ffmpeg -hide_banner -v error \
      -init_hw_device vaapi=va:/dev/dri/renderD128 -filter_hw_device va \
      -f lavfi -i testsrc=duration=0.2:size=640x360:rate=24 \
      -vf "format=nv12,hwupload" -c:v h264_vaapi -rc_mode CQP -qp 22 -f null - 2>&1; then
    echo "✓ Intel H.264 Hardware-Encoding funktioniert!"
  fi
fi

echo ""
echo "Fertig! Intel GPU-Treiber sind bereit."
