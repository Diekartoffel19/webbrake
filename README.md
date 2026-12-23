# WebBrake — HandBrake Web UI für Proxmox LXC & Server

**WebBrake** ist eine schlanke Web-Oberfläche für **HandBrakeCLI** (mit automatischem FFmpeg-Fallback), die Videodateien **direkt auf deinem Server** verkleinert — ohne Browser-Uploads.

## Features

- **Echtes HandBrake unter der Haube**: Nutzt `HandBrakeCLI` inkl. aller installierten Original-Presets (`HandBrakeCLI --preset-list`) sowie eigener Video-/Audio-/Untertitel-Einstellungen (H.265/HEVC, H.264, AV1, Intel QSV, VAAPI, NVIDIA NVENC).
- **Server-Dateibrowser**: Durchsuche Ordner direkt auf dem Server (`/media` oder beliebig konfigurierbar), wähle einzelne Videos oder ganze Ordner rekursiv aus, inkl. Video-Metadaten (`ffprobe`) und Vorschau-Thumbnails.
- **Sichere Ausgabemodi**:
  - Neben der Originaldatei mit Suffix (`_compressed`)
  - In separatem Ausgabeordner (Ordnerstruktur bleibt erhalten)
  - Originaldatei sicher ersetzen (schreibt zuerst in temporäre Datei und ersetzt erst nach fehlerfreiem Abschluss; optional überspringen falls Ergebnis größer ist)
- **Live-Warteschlange**: Persistente SQLite-Queue mit Live-Fortschritt (SSE), FPS, ETA, Vorher/Nachher-Ersparnis und Log-Ansicht.
- **Proxmox-LXC-ready**: 1-Befehl-Installation mit `systemd`-Service oder alternativ per Docker Compose.

---

## 1. Auf dein GitHub-Repo pushen

```bash
git init
git add .
git commit -m "Initial commit: WebBrake"
git branch -M main
git remote add origin https://github.com/<DEIN-USER>/<DEIN-REPO>.git
git push -u origin main
```

---

## 2. Im Proxmox LXC Container installieren (Empfohlen)

Erstelle in Proxmox einen Debian-12- oder Ubuntu-24.04-LXC (empfohlen: mind. 2–4 CPU-Kerne, 2 GB RAM).

### Schritt A: Video-Ordner in den LXC mounten (auf dem Proxmox-Host)

Falls deine Videos auf dem Proxmox-Host oder einem gemounteten NAS liegen (z. B. `/mnt/pve/media`), binde sie in der LXC-Konfiguration ein (`/etc/pve/lxc/<CTID>.conf`):

```ini
mp0: /mnt/pve/media,mp=/media
```

Container danach neu starten (`pct reboot <CTID>`).

### Schritt B: Repo klonen & installieren (im LXC Container)

```bash
apt update && apt install -y git
git clone https://github.com/<DEIN-USER>/<DEIN-REPO>.git /opt/webbrake
cd /opt/webbrake
bash install.sh
```

`install.sh` installiert automatisch `handbrake-cli`, `ffmpeg`, Python-Dependencies und richtet den `systemd`-Dienst `webbrake` auf Port **8080** ein.

Anschließend im Browser öffnen:

```text
http://<LXC-IP>:8080
```

### Updates im LXC einspielen

```bash
cd /opt/webbrake
bash update.sh
```

---

## 3. Alternative: Mit Docker Compose starten

```bash
git clone https://github.com/<DEIN-USER>/<DEIN-REPO>.git
cd <DEIN-REPO>
# Pfad zum Server-Videoordner in docker-compose.yml anpassen (z. B. /mnt/videos:/media)
docker compose up -d --build
```

---

## 4. Konfiguration

Alle Einstellungen können entweder in `.env` oder direkt in der Web-Oberfläche unter **⚙ Einstellungen** geändert werden:

| Variable | Standard | Beschreibung |
| --- | --- | --- |
| `PORT` | `8080` | Webserver-Port |
| `MEDIA_ROOT` | `/media` | Stammverzeichnis für den Server-Dateibrowser |
| `OUTPUT_ROOT` | `/media/compressed` | Standard-Ausgabeordner |
| `MAX_CONCURRENT_JOBS` | `1` | Parallele Kodierungen (1 empfohlen bei CPU) |
| `DEFAULT_ENGINE` | `auto` | `auto` (HandBrakeCLI bevorzugt), `handbrake` oder `ffmpeg` |

### Optional: Intel QuickSync / AMD VAAPI GPU-Passthrough in Proxmox LXC

In `/etc/pve/lxc/<CTID>.conf` auf dem Proxmox-Host ergänzen:

```ini
dev0: /dev/dri/card0,gid=44
dev1: /dev/dri/renderD128,gid=104
```

Danach kannst du in der Web-Oberfläche bei **Video-Encoder** direkt `Intel QuickSync` oder `VAAPI` auswählen.
