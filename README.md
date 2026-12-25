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

## 1. Im Proxmox LXC Container installieren (Empfohlen)

Erstelle in Proxmox einen Debian-12- oder Ubuntu-24.04-LXC (empfohlen: mind. 2–4 CPU-Kerne, 2 GB RAM).

### Schritt A: Container konfigurieren & Video-Ordner mounten (auf dem Proxmox-Host)

Ersetze `<ID>` durch deine Proxmox LXC-ID (und passe ggf. den Pfad zu deinem Media-Ordner an):

```bash
pct set <ID> -features nesting=1,keyctl=1
pct set <ID> -mp0 /mnt/pve/tank-nfs/data/media,mp=/media
pct reboot <ID>
```

### Schritt B: Repo klonen & installieren (im LXC Container)

```bash
apt update && apt install -y git
git clone https://github.com/Diekartoffel19/webbrake.git /opt/webbrake
cd /opt/webbrake
bash install.sh
```

`install.sh` installiert automatisch `handbrake-cli`, `ffmpeg`, Python-Dependencies und richtet den `systemd`-Dienst `webbrake` auf Port **8080** ein.

Anschließend im Browser öffnen:

```text
http://<LXC-IP>:8080
```

### Updates einspielen

**Auto-Update** ist standardmäßig aktiv (alle 15 Minuten) und installiert neue GitHub-Versionen vollautomatisch im Hintergrund, sobald keine Kodierung läuft. Einstellbar unter **⚙ Server → Software-Update**.

Manuelles Update ist ebenfalls jederzeit über **⚙ Server → ⬆ Updaten & Neustart** möglich — oder im LXC:

```bash
cd /opt/webbrake
bash update.sh
```

---

## 2. Alternative: Mit Docker Compose starten

```bash
git clone https://github.com/Diekartoffel19/webbrake.git
cd webbrake
# Pfad zum Server-Videoordner in docker-compose.yml anpassen (z. B. /mnt/videos:/media)
docker compose up -d --build
```

---

## 3. Konfiguration

Alle Einstellungen können entweder in `.env` oder direkt in der Web-Oberfläche unter **⚙ Einstellungen** geändert werden:

| Variable | Standard | Beschreibung |
| --- | --- | --- |
| `PORT` | `8080` | Webserver-Port |
| `MEDIA_ROOT` | `/media` | Stammverzeichnis für den Server-Dateibrowser |
| `OUTPUT_ROOT` | `/media/compressed` | Standard-Ausgabeordner |
| `MAX_CONCURRENT_JOBS` | `1` | Parallele Kodierungen (1 empfohlen bei CPU) |
| `DEFAULT_ENGINE` | `auto` | `auto` (HandBrakeCLI bevorzugt), `handbrake` oder `ffmpeg` |
| `AUTO_UPDATE` | `true` | Automatische Hintergrund-Updates von GitHub (wartet auf laufende Jobs) |
| `AUTO_UPDATE_INTERVAL_MINUTES` | `15` | Prüfintervall für Auto-Update in Minuten (`5`–`1440`) |

### Optional: Intel QuickSync / AMD VAAPI GPU-Passthrough in Proxmox LXC

1. Auf dem **Proxmox-Host** prüfen, wie das Gerät heißt (`ls -la /dev/dri`, meist `renderD128` und `card0` oder `card1`), und in `/etc/pve/lxc/<ID>.conf` (oder über Proxmox Web-UI → Ressourcen → Geräte-Passthrough) eintragen:

```ini
dev0: /dev/dri/renderD128,mode=0666
dev1: /dev/dri/card0,mode=0666
```

Container neu starten (`pct reboot <ID>`).

2. Im **Proxmox LXC** die Intel-Treiber installieren und testen:

```bash
cd /opt/webbrake
bash setup-intel-gpu.sh
```

Danach in der Web-Oberfläche unter **Video-Encoder** einfach `H.265 (VAAPI)` / `H.264 (VAAPI)` oder `Intel QuickSync` auswählen.
