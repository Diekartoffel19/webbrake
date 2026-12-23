/* WebBrake Frontend Application — Full HandBrake GUI */
(() => {
  "use strict";

  const state = {
    currentPath: "",
    parentPath: null,
    items: [],
    selectedFiles: new Map(), // relPath -> { name, size }
    inspectedMeta: null,
    quickProfiles: [],
    handbrakePresets: [],
    audioTracks: [
      {
        source_track: "1",
        codec: "av_aac",
        bitrate: 160,
        mixdown: "stereo",
        samplerate: "auto",
        gain: 0,
        drc: 0,
        name: "",
      },
    ],
    system: null,
    jobs: [],
    stats: null,
    jobFilter: "all",
    activeLogJobId: null,
    eventSource: null,
    previewTimer: null,
  };

  // ---------- Helpers ----------
  const $ = (id) => document.getElementById(id);

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatBytes(bytes) {
    if (bytes == null || Number.isNaN(bytes)) return "—";
    if (bytes === 0) return "0 B";
    const sign = bytes < 0 ? "-" : "";
    const abs = Math.abs(bytes);
    const units = ["B", "KB", "MB", "GB", "TB"];
    const i = Math.min(units.length - 1, Math.floor(Math.log(abs) / Math.log(1024)));
    const val = abs / Math.pow(1024, i);
    return `${sign}${val >= 100 || i === 0 ? val.toFixed(0) : val.toFixed(i === 1 ? 1 : 2)} ${units[i]}`;
  }

  function formatDuration(sec) {
    if (!sec || sec <= 0) return "—";
    const total = Math.round(sec);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
    return `${m}:${String(s).padStart(2, "0")}`;
  }

  function showToast(msg, type = "info") {
    const el = document.createElement("div");
    el.className = `toast ${type === "ok" ? "toast-ok" : type === "err" ? "toast-err" : ""}`;
    el.textContent = msg;
    $("toastContainer").appendChild(el);
    setTimeout(() => el.remove(), 4200);
  }

  async function api(url, options = {}) {
    const res = await fetch(url, {
      headers: { "Content-Type": "application/json", ...(options.headers || {}) },
      ...options,
    });
    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const err = await res.json();
        if (err.detail) detail = typeof err.detail === "string" ? err.detail : JSON.stringify(err.detail);
      } catch (_) {}
      throw new Error(detail);
    }
    if (res.status === 204) return null;
    return res.json();
  }

  // ---------- System & Presets ----------
  async function loadSystem() {
    try {
      const data = await api("/api/system");
      state.system = data;
      renderSystemHeader();
      if (data.settings?.output_root && !$("optOutputDir").value) {
        $("optOutputDir").placeholder = data.settings.output_root;
      }
    } catch (err) {
      showToast(`Systemstatus konnte nicht geladen werden: ${err.message}`, "err");
    }
  }

  function renderSystemHeader() {
    if (!state.system) return;
    const { engines, hardware, settings, stats } = state.system;
    const dot = $("engineDot");
    const text = $("engineText");

    if (engines.handbrake_available && engines.active_engine === "handbrake") {
      dot.className = "dot dot-ok";
      text.textContent = engines.handbrake_version || "HandBrakeCLI aktiv";
    } else if (engines.ffmpeg_available) {
      dot.className = "dot dot-warn";
      text.textContent = engines.handbrake_available
        ? "FFmpeg aktiv (HandBrake verfügbar)"
        : "FFmpeg Engine (HandBrakeCLI nicht installiert)";
    } else {
      dot.className = "dot dot-err";
      text.textContent = "Kein Encoder gefunden!";
    }

    const freeDisk = hardware.media_disk ? formatBytes(hardware.media_disk.free) : "—";
    const gpuFlags = [];
    if (hardware.gpu?.vaapi_qsv_dri) gpuFlags.push("VAAPI/QSV");
    if (hardware.gpu?.nvidia_smi) gpuFlags.push("NVENC");
    const gpuStr = gpuFlags.length ? ` · GPU: ${gpuFlags.join("/")}` : "";
    $("hardwareText").textContent = `${hardware.cpu_count} CPU · Frei: ${freeDisk}${gpuStr}`;

    $("mediaRootLabel").textContent = settings.media_root;
    renderSavings(stats || state.stats);
  }

  function renderSavings(stats) {
    if (!stats) return;
    const saved = formatBytes(stats.saved_bytes || 0);
    const pct = stats.saved_percent > 0 ? ` (-${stats.saved_percent}%)` : "";
    $("totalSavedText").textContent = `${saved}${pct}`;
  }

  async function loadPresets() {
    try {
      const data = await api("/api/presets");
      state.quickProfiles = data.quick_profiles || [];
      state.handbrakePresets = data.handbrake_presets || [];

      const qSelect = $("quickProfileSelect");
      qSelect.innerHTML = "";
      state.quickProfiles.forEach((p) => {
        const opt = document.createElement("option");
        opt.value = p.id;
        opt.textContent = p.name;
        qSelect.appendChild(opt);
      });
      const customOpt = document.createElement("option");
      customOpt.value = "custom";
      customOpt.textContent = "Benutzerdefiniert";
      qSelect.appendChild(customOpt);

      const hbSelect = $("hbPresetSelect");
      hbSelect.innerHTML = "";
      if (state.handbrakePresets.length > 0) {
        const byCat = new Map();
        for (const p of state.handbrakePresets) {
          if (!byCat.has(p.category)) byCat.set(p.category, []);
          byCat.get(p.category).push(p.name);
        }
        for (const [cat, names] of byCat.entries()) {
          const grp = document.createElement("optgroup");
          grp.label = cat;
          for (const n of names) {
            const opt = document.createElement("option");
            opt.value = n;
            opt.textContent = n;
            grp.appendChild(opt);
          }
          hbSelect.appendChild(grp);
        }
      } else {
        [
          "Fast 1080p30",
          "Fast 720p30",
          "HQ 1080p30 Surround",
          "Super HQ 1080p30 Surround",
          "H.265 MKV 1080p30",
          "H.265 MKV 2160p60",
        ].forEach((n) => {
          const opt = document.createElement("option");
          opt.value = n;
          opt.textContent = n;
          hbSelect.appendChild(opt);
        });
      }

      if (state.quickProfiles.length > 0) {
        applyQuickProfile(state.quickProfiles[0].id);
      }
    } catch (err) {
      showToast(`Presets konnten nicht geladen werden: ${err.message}`, "err");
    }
  }

  function resetAllControlsToBase() {
    $("optAlignAv").checked = false;
    $("optIpodAtom").checked = false;
    $("optRangeMode").value = "all";
    $("optRangeStart").value = "";
    $("optRangeEnd").value = "";
    $("optTitleNumber").value = "0";

    $("optResolution").value = "original";
    $("optCustomWidth").value = "";
    $("optCustomHeight").value = "";
    $("optAllowUpscaling").checked = false;
    $("optAnamorphic").value = "auto";
    $("optCropMode").value = "auto";
    $("optCropTop").value = "0";
    $("optCropBottom").value = "0";
    $("optCropLeft").value = "0";
    $("optCropRight").value = "0";
    $("optRotation").value = "0";
    $("optHflip").checked = false;
    $("optPadMode").value = "none";
    $("optPadTop").value = "0";
    $("optPadBottom").value = "0";
    $("optPadLeft").value = "0";
    $("optPadRight").value = "0";

    $("optDetelecine").value = "off";
    $("optCombDetect").value = "off";
    $("optDeinterlace").value = "off";
    $("optDeinterlacePreset").value = "default";
    $("optDenoise").value = "off";
    $("optDenoisePreset").value = "light";
    $("optDenoiseTune").value = "none";
    $("optChromaSmooth").value = "off";
    $("optSharpen").value = "off";
    $("optSharpenPreset").value = "light";
    $("optDeblock").value = "off";
    $("optColorspace").value = "off";
    $("optGrayscale").checked = false;

    $("optTune").value = "none";
    $("optProfile").value = "auto";
    $("optLevel").value = "auto";
    $("optExtraEncoderOpts").value = "";
    $("optTwoPass").checked = false;
    $("optTurboFirstPass").checked = true;

    $("useMultiAudioToggle").checked = false;
    $("optAudioMixdown").value = "stereo";
    $("optAudioSamplerate").value = "auto";
    $("optAudioGain").value = "0";
    $("optAudioDrc").value = "0";

    $("optSubtitleTracks").value = "";
    $("optSubtitleBurnTrack").value = "";
    $("optSubtitleForced").checked = false;
    $("optSubtitleBurned").checked = false;
    $("optExternalSrt").value = "";
    $("optExternalSrtLang").value = "deu";

    $("optIncludeChapters").checked = true;
  }

  function applyQuickProfile(profileId) {
    const profile = state.quickProfiles.find((p) => p.id === profileId);
    if (!profile) {
      $("quickProfileDesc").textContent = "Benutzerdefinierte HandBrake-Einstellungen aktiv.";
      return;
    }
    resetAllControlsToBase();
    $("quickProfileSelect").value = profile.id;
    $("quickProfileDesc").textContent = profile.description;

    const o = profile.options;
    const hbAvailable = Boolean(state.system?.engines?.handbrake_available);
    const useNative = Boolean(o.use_handbrake_preset && hbAvailable);
    $("useHbPresetToggle").checked = useNative;
    if (o.handbrake_preset) {
      const exists = Array.from($("hbPresetSelect").options).some((opt) => opt.value === o.handbrake_preset);
      if (exists) $("hbPresetSelect").value = o.handbrake_preset;
    }
    $("optContainer").value = o.container || "mp4";
    $("optWebOptimized").checked = Boolean(o.web_optimized);
    $("optEncoder").value = o.video_encoder || "x265";
    $("optPreset").value = o.encoder_preset || "medium";
    $("optRf").value = o.rf ?? 24;
    $("optResolution").value = o.max_resolution || "original";
    $("optFramerate").value = o.framerate || "same";
    const fpsMode = o.framerate_mode || "pfr";
    const fpsRadio = document.querySelector(`input[name="framerateMode"][value="${fpsMode}"]`);
    if (fpsRadio) fpsRadio.checked = true;
    $("optAudioMode").value = o.audio_mode || "aac_128";
    $("optAllAudio").checked = Boolean(o.all_audio_tracks);
    $("optSubtitleMode").value = o.subtitle_mode || "none";
    $("optIncludeChapters").checked = o.include_chapters !== false;

    document.querySelector('input[name="qualityMode"][value="rf"]').checked = true;
    syncAllConditionalUI();
  }

  // ---------- Server File Browser ----------
  async function loadDirectory(path = state.currentPath) {
    const videosOnly = $("videosOnlyToggle").checked;
    try {
      const data = await api(
        `/api/files?path=${encodeURIComponent(path)}&videos_only=${videosOnly}`
      );
      state.currentPath = data.current_path;
      state.parentPath = data.parent_path;
      state.items = data.items || [];
      $("mediaRootLabel").textContent = data.media_root;
      $("btnUpDir").disabled = data.parent_path === null;
      renderBreadcrumbs(data.breadcrumbs || []);
      renderFileTable();
    } catch (err) {
      $("fileTableBody").innerHTML = `<tr><td colspan="4" class="empty-cell">Fehler: ${escapeHtml(err.message)}</td></tr>`;
      showToast(err.message, "err");
    }
  }

  function renderBreadcrumbs(crumbs) {
    const el = $("breadcrumbs");
    el.innerHTML = "";
    crumbs.forEach((c, idx) => {
      if (idx > 0) {
        const sep = document.createElement("span");
        sep.className = "crumb-sep";
        sep.textContent = "/";
        el.appendChild(sep);
      }
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "crumb-btn";
      btn.textContent = c.name;
      btn.addEventListener("click", () => loadDirectory(c.path));
      el.appendChild(btn);
    });
  }

  function getFilteredItems() {
    const q = $("fileFilterInput").value.trim().toLowerCase();
    if (!q) return state.items;
    return state.items.filter((item) => item.name.toLowerCase().includes(q));
  }

  function renderFileTable() {
    const tbody = $("fileTableBody");
    const items = getFilteredItems();

    if (items.length === 0) {
      tbody.innerHTML = `<tr><td colspan="4" class="empty-cell">Keine passenden Dateien oder Ordner gefunden.</td></tr>`;
      return;
    }

    tbody.innerHTML = "";
    for (const item of items) {
      const tr = document.createElement("tr");
      const isSelected = !item.is_dir && state.selectedFiles.has(item.path);
      if (isSelected) tr.classList.add("selected");

      const tdCheck = document.createElement("td");
      tdCheck.className = "col-check";
      if (!item.is_dir && item.is_video) {
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = isSelected;
        cb.addEventListener("change", () => toggleSelectFile(item));
        tdCheck.appendChild(cb);
      }
      tr.appendChild(tdCheck);

      const tdName = document.createElement("td");
      const nameWrap = document.createElement("div");
      nameWrap.className = "file-name-cell";
      if (item.is_dir) {
        nameWrap.innerHTML = `<span>📁</span><span>${escapeHtml(item.name)}</span>`;
        nameWrap.addEventListener("click", () => loadDirectory(item.path));
      } else {
        const extBadge = item.extension
          ? `<span class="file-ext">${escapeHtml(item.extension)}</span>`
          : "";
        nameWrap.innerHTML = `${extBadge}<span>${escapeHtml(item.name)}</span>`;
        nameWrap.addEventListener("click", () => {
          if (item.is_video) toggleSelectFile(item);
        });
      }
      tdName.appendChild(nameWrap);
      tr.appendChild(tdName);

      const tdSize = document.createElement("td");
      tdSize.className = "col-size";
      tdSize.textContent = item.is_dir ? "Ordner" : formatBytes(item.size);
      tr.appendChild(tdSize);

      const tdAct = document.createElement("td");
      tdAct.className = "col-action";
      if (!item.is_dir && item.is_video) {
        const infoBtn = document.createElement("button");
        infoBtn.type = "button";
        infoBtn.className = "btn btn-ghost btn-xs";
        infoBtn.title = "Video-Details & Vorschau anzeigen";
        infoBtn.textContent = "ℹ";
        infoBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          inspectVideo(item.path);
        });
        tdAct.appendChild(infoBtn);
      }
      tr.appendChild(tdAct);

      tbody.appendChild(tr);
    }
  }

  function toggleSelectFile(item) {
    if (state.selectedFiles.has(item.path)) {
      state.selectedFiles.delete(item.path);
    } else {
      state.selectedFiles.set(item.path, { name: item.name, size: item.size || 0 });
    }
    updateSelectionUI();
    renderFileTable();
  }

  function updateSelectionUI() {
    const count = state.selectedFiles.size;
    let totalBytes = 0;
    for (const f of state.selectedFiles.values()) totalBytes += f.size || 0;

    $("selectedCount").textContent = String(count);
    $("selectedSize").textContent = `(${formatBytes(totalBytes)})`;

    const btn = $("btnStartCompress");
    btn.disabled = count === 0;
    btn.textContent =
      count === 0
        ? "▶ Videos zur Warteschlange hinzufügen"
        : `▶ ${count} Video${count === 1 ? "" : "s"} (${formatBytes(totalBytes)}) komprimieren`;
    schedulePreviewUpdate();
  }

  async function inspectVideo(relPath) {
    const box = $("videoInspector");
    box.classList.remove("hidden");
    $("btnLoadAudioTracks").classList.add("hidden");
    $("inspectorName").textContent = "Analysiere Video...";
    $("inspectorBadges").innerHTML = "";
    $("inspectorExtra").textContent = "";
    state.inspectedMeta = null;

    const thumb = $("inspectorThumb");
    const fallback = $("inspectorThumbFallback");
    thumb.style.display = "none";
    fallback.style.display = "block";
    thumb.onload = () => {
      thumb.style.display = "block";
      fallback.style.display = "none";
    };
    thumb.onerror = () => {
      thumb.style.display = "none";
      fallback.style.display = "block";
    };
    thumb.src = `/api/thumbnail?path=${encodeURIComponent(relPath)}`;

    try {
      const meta = await api(`/api/probe?path=${encodeURIComponent(relPath)}`);
      state.inspectedMeta = meta;
      $("inspectorName").textContent = meta.name;
      const badges = [];
      if (meta.width && meta.height) badges.push(`${meta.width}×${meta.height}`);
      if (meta.video_codec) badges.push(meta.video_codec.toUpperCase());
      if (meta.fps) badges.push(`${meta.fps} FPS`);
      if (meta.duration) badges.push(formatDuration(meta.duration));
      if (meta.bitrate) badges.push(`${Math.round(meta.bitrate / 1000)} kbps`);
      badges.push(formatBytes(meta.size));

      $("inspectorBadges").innerHTML = badges
        .map((b) => `<span class="badge badge-info">${escapeHtml(b)}</span>`)
        .join("");

      const audioTracks = meta.audio_tracks || [];
      if (audioTracks.length > 0) {
        $("btnLoadAudioTracks").classList.remove("hidden");
      }
      const audioDesc = audioTracks
        .map((a, i) => `#${i + 1} ${(a.codec || "?").toUpperCase()} ${a.channels || "?"}ch (${a.language || "und"})`)
        .join(", ");
      const subTracks = meta.subtitle_tracks || [];
      const subDesc = subTracks
        .map((s, i) => `#${i + 1} ${s.language || "und"} (${s.codec || "?"})`)
        .join(", ");
      $("inspectorExtra").textContent = `Ton: ${audioDesc || "Keine"} · Untertitel (${subTracks.length}): ${subDesc || "Keine"}`;
    } catch (err) {
      $("inspectorName").textContent = "Analyse fehlgeschlagen";
      $("inspectorExtra").textContent = err.message;
    }
  }

  // ---------- Multi-Track Audio Table ----------
  const AUDIO_CODEC_OPTIONS = [
    ["av_aac", "AAC (av_aac)"],
    ["ac3", "AC3"],
    ["eac3", "E-AC3"],
    ["opus", "Opus"],
    ["vorbis", "Vorbis"],
    ["mp3", "MP3"],
    ["flac16", "FLAC 16-Bit"],
    ["flac24", "FLAC 24-Bit"],
    ["copy", "Auto Passthrough (Copy)"],
    ["copy:aac", "AAC Passthrough"],
    ["copy:ac3", "AC3 Passthrough"],
    ["copy:eac3", "E-AC3 Passthrough"],
    ["copy:dts", "DTS Passthrough"],
    ["copy:dtshd", "DTS-HD Passthrough"],
    ["copy:truehd", "TrueHD Passthrough"],
    ["copy:mp3", "MP3 Passthrough"],
  ];

  const MIXDOWN_OPTIONS = [
    ["stereo", "Stereo"],
    ["mono", "Mono"],
    ["dpl2", "Dolby Pro Logic II"],
    ["5point1", "5.1 Kanäle"],
    ["6point1", "6.1 Kanäle"],
    ["7point1", "7.1 Kanäle"],
    ["auto", "Auto"],
  ];

  const SAMPLERATE_OPTIONS = [
    ["auto", "Auto"],
    ["48", "48 kHz"],
    ["44.1", "44.1 kHz"],
    ["32", "32 kHz"],
    ["24", "24 kHz"],
    ["22.05", "22.05 kHz"],
  ];

  function renderAudioTracksTable() {
    const container = $("audioTracksContainer");
    container.innerHTML = "";
    state.audioTracks.forEach((track, idx) => {
      const isCopy = track.codec.startsWith("copy");
      const card = document.createElement("div");
      card.className = "audio-track-card";

      const codecOpts = AUDIO_CODEC_OPTIONS.map(
        ([v, l]) => `<option value="${v}" ${track.codec === v ? "selected" : ""}>${l}</option>`
      ).join("");
      const mixOpts = MIXDOWN_OPTIONS.map(
        ([v, l]) => `<option value="${v}" ${track.mixdown === v ? "selected" : ""}>${l}</option>`
      ).join("");
      const srOpts = SAMPLERATE_OPTIONS.map(
        ([v, l]) => `<option value="${v}" ${track.samplerate === v ? "selected" : ""}>${l}</option>`
      ).join("");
      const brOpts = [64, 96, 128, 160, 192, 256, 320, 384, 448, 640]
        .map((b) => `<option value="${b}" ${Number(track.bitrate) === b ? "selected" : ""}>${b} kbps</option>`)
        .join("");

      card.innerHTML = `
        <div class="audio-track-header">
          <span>Tonspur #${idx + 1}</span>
          <button type="button" class="btn btn-ghost btn-xs" data-remove="${idx}" ${state.audioTracks.length <= 1 ? "disabled" : ""}>✕ Entfernen</button>
        </div>
        <div class="audio-track-grid">
          <div>
            <label>Quellspur</label>
            <input type="text" class="input" data-field="source_track" value="${escapeHtml(track.source_track)}" placeholder="1" />
          </div>
          <div>
            <label>Codec</label>
            <select class="select" data-field="codec">${codecOpts}</select>
          </div>
          <div>
            <label>Bitrate</label>
            <select class="select" data-field="bitrate" ${isCopy ? "disabled" : ""}>${brOpts}</select>
          </div>
          <div>
            <label>Mixdown</label>
            <select class="select" data-field="mixdown" ${isCopy ? "disabled" : ""}>${mixOpts}</select>
          </div>
          <div>
            <label>Samplerate</label>
            <select class="select" data-field="samplerate" ${isCopy ? "disabled" : ""}>${srOpts}</select>
          </div>
          <div>
            <label>Gain (dB)</label>
            <input type="number" class="input" data-field="gain" min="-20" max="20" step="1" value="${track.gain}" ${isCopy ? "disabled" : ""} />
          </div>
          <div>
            <label>DRC</label>
            <input type="number" class="input" data-field="drc" min="0" max="4" step="0.1" value="${track.drc}" ${isCopy ? "disabled" : ""} />
          </div>
          <div>
            <label>Spurname</label>
            <input type="text" class="input" data-field="name" value="${escapeHtml(track.name)}" placeholder="z. B. Deutsch" />
          </div>
        </div>
      `;

      card.querySelectorAll("[data-field]").forEach((el) => {
        el.addEventListener("change", () => {
          const field = el.dataset.field;
          if (field === "bitrate") state.audioTracks[idx][field] = Number(el.value);
          else if (field === "gain" || field === "drc") state.audioTracks[idx][field] = Number(el.value) || 0;
          else state.audioTracks[idx][field] = el.value;
          if (field === "codec") renderAudioTracksTable();
          updateSummaryAndPreview();
        });
      });

      card.querySelector("[data-remove]")?.addEventListener("click", () => {
        if (state.audioTracks.length > 1) {
          state.audioTracks.splice(idx, 1);
          renderAudioTracksTable();
          updateSummaryAndPreview();
        }
      });

      container.appendChild(card);
    });
  }

  function loadInspectedAudioTracks() {
    const tracks = state.inspectedMeta?.audio_tracks || [];
    if (tracks.length === 0) return;
    state.audioTracks = tracks.map((t, i) => ({
      source_track: String(i + 1),
      codec: "av_aac",
      bitrate: (t.channels || 2) > 2 ? 320 : 160,
      mixdown: (t.channels || 2) >= 6 ? "5point1" : "stereo",
      samplerate: "auto",
      gain: 0,
      drc: 0,
      name: t.title || (t.language && t.language !== "und" ? t.language.toUpperCase() : ""),
    }));
    $("useMultiAudioToggle").checked = true;
    renderAudioTracksTable();
    syncAllConditionalUI();
    // Switch to Audio tab
    document.querySelector('.tab[data-tab="audio"]')?.click();
    showToast(`${tracks.length} Tonspur(en) in den Audio-Tab übernommen`, "ok");
  }

  // ---------- Compression Settings UI ----------
  function updateRfLabel() {
    const rf = Number($("optRf").value);
    $("rfValueLabel").textContent = String(rf);
    const hint = $("rfQualityHint");
    if (rf <= 16) {
      hint.textContent = "Nahezu verlustfrei · sehr große Datei";
      hint.className = "badge badge-warn";
    } else if (rf <= 22) {
      hint.textContent = "Hohe Qualität · Empfohlen für Filme";
      hint.className = "badge badge-ok";
    } else if (rf <= 27) {
      hint.textContent = "Ausgewogen · starke Verkleinerung";
      hint.className = "badge badge-info";
    } else {
      hint.textContent = "Maximale Kompression · sichtbare Verluste möglich";
      hint.className = "badge badge-warn";
    }
  }

  function syncAllConditionalUI() {
    updateRfLabel();

    // Native HandBrakeCLI preset lock
    const useNative = $("useHbPresetToggle").checked;
    $("hbPresetSelectWrap").classList.toggle("hidden", !useNative);
    document.querySelectorAll(".custom-only-wrap").forEach((el) => {
      el.classList.toggle("disabled-block", useNative);
    });

    // Range
    const rMode = $("optRangeMode").value;
    const rangeDisabled = rMode === "all";
    $("optRangeStart").disabled = rangeDisabled;
    $("optRangeEnd").disabled = rangeDisabled;
    if (rMode === "chapters") {
      $("rangeStartLabel").textContent = "Kapitel von";
      $("rangeEndLabel").textContent = "Kapitel bis";
      $("optRangeStart").placeholder = "1";
      $("optRangeEnd").placeholder = "5";
    } else if (rMode === "seconds") {
      $("rangeStartLabel").textContent = "Start (Sek.)";
      $("rangeEndLabel").textContent = "Dauer (Sek.)";
      $("optRangeStart").placeholder = "0";
      $("optRangeEnd").placeholder = "60";
    } else if (rMode === "frames") {
      $("rangeStartLabel").textContent = "Start-Frame";
      $("rangeEndLabel").textContent = "Anzahl Frames";
      $("optRangeStart").placeholder = "0";
      $("optRangeEnd").placeholder = "500";
    }

    // Dimensions
    $("customDimGroup").classList.toggle("hidden", $("optResolution").value !== "custom");
    $("customCropGroup").classList.toggle("hidden", $("optCropMode").value !== "custom");
    $("customPadGroup").classList.toggle("hidden", $("optPadMode").value !== "custom");

    // Quality mode
    const qMode = document.querySelector('input[name="qualityMode"]:checked')?.value || "rf";
    $("rfControl").classList.toggle("hidden", qMode !== "rf");
    $("bitrateControl").classList.toggle("hidden", qMode !== "bitrate");

    // Audio mode
    const useMulti = $("useMultiAudioToggle").checked;
    $("simpleAudioSection").classList.toggle("hidden", useMulti);
    $("multiAudioSection").classList.toggle("hidden", !useMulti);
    $("btnAddAudioTrack").classList.toggle("hidden", !useMulti);

    // Subtitles
    const sMode = $("optSubtitleMode").value;
    $("customSubGroup").classList.toggle("hidden", sMode !== "custom");
    $("subFlagsGroup").classList.toggle("hidden", sMode === "none" || sMode === "all");

    // Output
    const oMode = $("optOutputMode").value;
    $("suffixGroup").classList.toggle("hidden", oMode === "replace");
    $("outputDirGroup").classList.toggle("hidden", oMode !== "output_dir");
    $("replaceWarning").classList.toggle("hidden", oMode !== "replace");

    updateSummaryAndPreview();
  }

  function collectEncodeOptions() {
    const qualityMode = document.querySelector('input[name="qualityMode"]:checked')?.value || "rf";
    const framerateMode = document.querySelector('input[name="framerateMode"]:checked')?.value || "pfr";
    const useMultiAudio = $("useMultiAudioToggle").checked;
    const burnTrackVal = $("optSubtitleBurnTrack").value.trim();

    return {
      engine: $("optEngine").value,
      use_handbrake_preset: $("useHbPresetToggle").checked,
      handbrake_preset: $("hbPresetSelect").value || "Fast 1080p30",

      // Summary
      container: $("optContainer").value,
      web_optimized: $("optWebOptimized").checked,
      align_av: $("optAlignAv").checked,
      ipod_atom: $("optIpodAtom").checked,
      range_mode: $("optRangeMode").value,
      range_start: $("optRangeStart").value.trim(),
      range_end: $("optRangeEnd").value.trim(),
      title_number: Number($("optTitleNumber").value) || 0,

      // Dimensions
      max_resolution: $("optResolution").value,
      custom_width: $("optCustomWidth").value ? Number($("optCustomWidth").value) : null,
      custom_height: $("optCustomHeight").value ? Number($("optCustomHeight").value) : null,
      allow_upscaling: $("optAllowUpscaling").checked,
      anamorphic: $("optAnamorphic").value,
      crop_mode: $("optCropMode").value,
      crop_top: Number($("optCropTop").value) || 0,
      crop_bottom: Number($("optCropBottom").value) || 0,
      crop_left: Number($("optCropLeft").value) || 0,
      crop_right: Number($("optCropRight").value) || 0,
      rotation: Number($("optRotation").value) || 0,
      hflip: $("optHflip").checked,
      pad_mode: $("optPadMode").value,
      pad_top: Number($("optPadTop").value) || 0,
      pad_bottom: Number($("optPadBottom").value) || 0,
      pad_left: Number($("optPadLeft").value) || 0,
      pad_right: Number($("optPadRight").value) || 0,

      // Filters
      detelecine: $("optDetelecine").value,
      comb_detect: $("optCombDetect").value,
      deinterlace: $("optDeinterlace").value,
      deinterlace_preset: $("optDeinterlacePreset").value,
      denoise: $("optDenoise").value,
      denoise_preset: $("optDenoisePreset").value,
      denoise_tune: $("optDenoiseTune").value,
      chroma_smooth: $("optChromaSmooth").value,
      sharpen: $("optSharpen").value,
      sharpen_preset: $("optSharpenPreset").value,
      deblock: $("optDeblock").value,
      colorspace: $("optColorspace").value,
      grayscale: $("optGrayscale").checked,

      // Video
      video_encoder: $("optEncoder").value,
      quality_mode: qualityMode,
      rf: Number($("optRf").value),
      video_bitrate_kbps: Number($("optBitrate").value) || 2500,
      two_pass: $("optTwoPass").checked,
      turbo_first_pass: $("optTurboFirstPass").checked,
      encoder_preset: $("optPreset").value,
      encoder_tune: $("optTune").value,
      encoder_profile: $("optProfile").value,
      encoder_level: $("optLevel").value,
      extra_encoder_opts: $("optExtraEncoderOpts").value.trim(),
      framerate: $("optFramerate").value,
      framerate_mode: framerateMode,

      // Audio
      audio_mode: $("optAudioMode").value,
      all_audio_tracks: $("optAllAudio").checked,
      audio_mixdown: $("optAudioMixdown").value,
      audio_samplerate: $("optAudioSamplerate").value,
      audio_gain: Number($("optAudioGain").value) || 0,
      audio_drc: Number($("optAudioDrc").value) || 0,
      audio_tracks: useMultiAudio ? state.audioTracks : [],

      // Subtitles
      subtitle_mode: $("optSubtitleMode").value,
      subtitle_tracks: $("optSubtitleTracks").value.trim(),
      subtitle_forced: $("optSubtitleForced").checked,
      subtitle_burned: $("optSubtitleBurned").checked,
      subtitle_burn_track: burnTrackVal ? Number(burnTrackVal) : null,
      external_srt_path: $("optExternalSrt").value.trim(),
      external_srt_lang: $("optExternalSrtLang").value.trim() || "deu",

      // Chapters & Output
      include_chapters: $("optIncludeChapters").checked,
      output_mode: $("optOutputMode").value,
      filename_suffix: $("optSuffix").value,
      output_dir: $("optOutputDir").value.trim() || null,
      skip_if_larger: $("optSkipLarger").checked,
      preserve_timestamps: $("optPreserveTimestamps").checked,
    };
  }

  function updateSummaryAndPreview() {
    const o = collectEncodeOptions();
    const resStr =
      o.max_resolution === "custom"
        ? `${o.custom_width || "Auto"}×${o.custom_height || "Auto"}`
        : o.max_resolution === "original"
        ? "Original"
        : `Max. ${o.max_resolution}`;
    const fpsStr =
      o.framerate === "same"
        ? `Wie Quelle (${o.framerate_mode.toUpperCase()})`
        : `${o.framerate} FPS (${o.framerate_mode.toUpperCase()})`;
    const qualStr =
      o.quality_mode === "bitrate"
        ? `${o.video_bitrate_kbps} kbps${o.two_pass ? " · 2-Pass" : ""}`
        : `RF ${o.rf}`;

    const activeFilters = [];
    if (o.deinterlace !== "off") activeFilters.push(`Deinterlace (${o.deinterlace})`);
    if (o.denoise !== "off") activeFilters.push(`Denoise (${o.denoise})`);
    if (o.sharpen !== "off") activeFilters.push(`Sharpen (${o.sharpen})`);
    if (o.deblock !== "off") activeFilters.push("Deblock");
    if (o.grayscale) activeFilters.push("Graustufen");
    if (o.rotation !== 0) activeFilters.push(`Drehen ${o.rotation}°`);
    if (o.hflip) activeFilters.push("Spiegeln");

    const audioStr =
      o.audio_tracks.length > 0
        ? `${o.audio_tracks.length} Spur(en) (${o.audio_tracks.map((t) => t.codec).join(", ")})`
        : `${o.audio_mode}${o.all_audio_tracks ? " · Alle Spuren" : ""}`;

    $("summaryCard").innerHTML = o.use_handbrake_preset
      ? `
        <div class="summary-row"><span>Modus</span><strong>HandBrakeCLI Preset: ${escapeHtml(o.handbrake_preset)}</strong></div>
        <div class="summary-row"><span>Container</span><strong>${o.container.toUpperCase()}${o.web_optimized ? " · Web-Optimiert" : ""}</strong></div>
        <div class="summary-row"><span>Kapitel</span><strong>${o.include_chapters ? "Behalten" : "Entfernen"}</strong></div>
      `
      : `
        <div class="summary-row"><span>Video</span><strong>${escapeHtml(o.video_encoder)} · ${escapeHtml(qualStr)} · ${escapeHtml(o.encoder_preset)}</strong></div>
        <div class="summary-row"><span>Auflösung &amp; FPS</span><strong>${escapeHtml(resStr)} · ${escapeHtml(fpsStr)}</strong></div>
        <div class="summary-row"><span>Filter</span><strong>${escapeHtml(activeFilters.length ? activeFilters.join(", ") : "Keine")}</strong></div>
        <div class="summary-row"><span>Audio</span><strong>${escapeHtml(audioStr)}</strong></div>
        <div class="summary-row"><span>Untertitel &amp; Kapitel</span><strong>${escapeHtml(o.subtitle_mode)} · Kapitel: ${o.include_chapters ? "Ja" : "Nein"}</strong></div>
      `;

    schedulePreviewUpdate();
  }

  function schedulePreviewUpdate() {
    if (state.previewTimer) clearTimeout(state.previewTimer);
    state.previewTimer = setTimeout(fetchCommandPreview, 220);
  }

  async function fetchCommandPreview() {
    const firstFile = state.selectedFiles.keys().next().value || "beispiel.mkv";
    try {
      const res = await api("/api/command-preview", {
        method: "POST",
        body: JSON.stringify({ sample_file: firstFile, options: collectEncodeOptions() }),
      });
      $("cliPreviewBox").textContent = res.command;
    } catch (err) {
      $("cliPreviewBox").textContent = `Vorschau-Fehler: ${err.message}`;
    }
  }

  async function startCompression() {
    const files = Array.from(state.selectedFiles.keys());
    if (files.length === 0) return;

    const options = collectEncodeOptions();
    if (options.output_mode === "replace") {
      const ok = window.confirm(
        `Achtung: ${files.length} Originaldatei(en) werden nach erfolgreicher Kompression ersetzt. Fortfahren?`
      );
      if (!ok) return;
    }

    const btn = $("btnStartCompress");
    btn.disabled = true;
    try {
      const res = await api("/api/jobs", {
        method: "POST",
        body: JSON.stringify({ files, options }),
      });
      showToast(`${res.count} Job(s) zur Warteschlange hinzugefügt`, "ok");
      state.selectedFiles.clear();
      updateSelectionUI();
      renderFileTable();
      await loadJobs();
    } catch (err) {
      showToast(`Fehler beim Starten: ${err.message}`, "err");
      updateSelectionUI();
    }
  }

  // ---------- Queue & SSE ----------
  async function loadJobs() {
    try {
      const data = await api("/api/jobs");
      state.jobs = data.jobs || [];
      state.stats = data.stats;
      renderSavings(state.stats);
      renderQueue();
    } catch (err) {
      showToast(`Warteschlange konnte nicht geladen werden: ${err.message}`, "err");
    }
  }

  function upsertJob(job) {
    const idx = state.jobs.findIndex((j) => j.id === job.id);
    if (idx >= 0) {
      state.jobs[idx] = job;
    } else {
      state.jobs.unshift(job);
    }
    const rank = { running: 0, queued: 1, completed: 2, failed: 3, cancelled: 4 };
    state.jobs.sort((a, b) => {
      const ra = rank[a.status] ?? 5;
      const rb = rank[b.status] ?? 5;
      if (ra !== rb) return ra - rb;
      return (b.created_at || 0) - (a.created_at || 0);
    });
    renderQueue();
  }

  function renderQueue() {
    const counters = { running: 0, queued: 0, completed: 0, failed: 0 };
    for (const j of state.jobs) {
      if (j.status in counters) counters[j.status] += 1;
    }

    $("queueCounters").innerHTML = [
      counters.running ? `<span class="badge badge-warn">Aktiv: ${counters.running}</span>` : "",
      counters.queued ? `<span class="badge badge-info">Wartend: ${counters.queued}</span>` : "",
      counters.completed ? `<span class="badge badge-ok">Fertig: ${counters.completed}</span>` : "",
      counters.failed ? `<span class="badge badge-err">Fehler: ${counters.failed}</span>` : "",
    ].join("");

    const filtered = state.jobs.filter((j) => {
      if (state.jobFilter === "active") return j.status === "running" || j.status === "queued";
      if (state.jobFilter === "completed") return j.status === "completed";
      if (state.jobFilter === "failed") return j.status === "failed" || j.status === "cancelled";
      return true;
    });

    const container = $("queueList");
    if (filtered.length === 0) {
      container.innerHTML = `<div class="empty-state">Keine Jobs in dieser Ansicht.</div>`;
      return;
    }

    container.innerHTML = "";
    for (const job of filtered) {
      container.appendChild(buildJobCard(job));
    }
  }

  function statusBadgeHtml(status) {
    switch (status) {
      case "running":
        return `<span class="badge badge-warn">⚡ Komprimiere</span>`;
      case "queued":
        return `<span class="badge badge-info">⏳ Wartend</span>`;
      case "completed":
        return `<span class="badge badge-ok">✓ Fertig</span>`;
      case "failed":
        return `<span class="badge badge-err">✕ Fehler</span>`;
      case "cancelled":
        return `<span class="badge badge-muted">■ Abgebrochen</span>`;
      default:
        return `<span class="badge badge-muted">${escapeHtml(status)}</span>`;
    }
  }

  function buildJobCard(job) {
    const card = document.createElement("div");
    card.className = `job-card status-${job.status}`;

    const opt = job.options || {};
    const codecLabel = opt.use_handbrake_preset
      ? `Preset: ${opt.handbrake_preset}`
      : `${(opt.video_encoder || "x265").toUpperCase()} · ${
          opt.quality_mode === "bitrate" ? `${opt.video_bitrate_kbps}k` : `RF ${opt.rf ?? 24}`
        } · ${(opt.container || "mp4").toUpperCase()}`;

    let sizeSummary = `Original: ${formatBytes(job.input_size)}`;
    if (job.status === "completed" && job.output_size != null) {
      if (job.skipped_larger) {
        sizeSummary += ` → Übersprungen (Original behalten)`;
      } else {
        const pct = job.saved_percent != null ? ` (${job.saved_percent >= 0 ? "-" : "+"}${Math.abs(job.saved_percent)}%)` : "";
        sizeSummary += ` → <strong>${formatBytes(job.output_size)}</strong> <span class="badge badge-ok">${escapeHtml(pct.trim())}</span>`;
      }
    }

    const progressPct = job.status === "completed" ? 100 : Math.max(0, Math.min(100, job.progress || 0));
    const showProgress = job.status === "running" || job.status === "queued";

    card.innerHTML = `
      <div class="job-top">
        <div class="job-title-wrap">
          <div class="job-filename">${escapeHtml(job.filename)}</div>
          <div class="job-sub">${escapeHtml(job.input_rel_path || job.input_path)} → ${escapeHtml(job.output_path)}</div>
        </div>
        <div class="job-actions">
          ${statusBadgeHtml(job.status)}
          <span class="badge badge-muted">${escapeHtml(job.engine)}</span>
          <span class="badge badge-muted">${escapeHtml(codecLabel)}</span>
          <button class="btn btn-ghost btn-xs" data-action="log" type="button">Log</button>
          ${
            job.status === "running" || job.status === "queued"
              ? `<button class="btn btn-danger btn-xs" data-action="cancel" type="button">Abbrechen</button>`
              : `<button class="btn btn-ghost btn-xs" data-action="retry" type="button">↻ Neu</button>
                 <button class="btn btn-ghost btn-xs" data-action="delete" type="button">🗑</button>`
          }
        </div>
      </div>
      ${
        showProgress
          ? `<div class="progress-wrap"><div class="progress-bar" style="width:${progressPct}%"></div></div>`
          : ""
      }
      <div class="job-meta-row">
        <div class="job-meta-left">
          <span>${sizeSummary}</span>
          ${job.note ? `<span>· ${escapeHtml(job.note)}</span>` : ""}
        </div>
        <div class="job-meta-right">
          ${job.status === "running" ? `<strong>${progressPct.toFixed(1)}%</strong>` : ""}
          ${job.fps ? `<span>${job.fps} fps</span>` : ""}
          ${job.eta ? `<span>ETA ${escapeHtml(job.eta)}</span>` : ""}
        </div>
      </div>
      ${job.error ? `<div class="job-error">${escapeHtml(job.error)}</div>` : ""}
    `;

    card.querySelector('[data-action="log"]')?.addEventListener("click", () => openLogModal(job.id));
    card.querySelector('[data-action="cancel"]')?.addEventListener("click", async () => {
      try {
        await api(`/api/jobs/${job.id}/cancel`, { method: "POST" });
        showToast("Job abgebrochen");
      } catch (err) {
        showToast(err.message, "err");
      }
    });
    card.querySelector('[data-action="retry"]')?.addEventListener("click", async () => {
      try {
        await api(`/api/jobs/${job.id}/retry`, { method: "POST" });
        showToast("Job erneut eingereiht", "ok");
      } catch (err) {
        showToast(err.message, "err");
      }
    });
    card.querySelector('[data-action="delete"]')?.addEventListener("click", async () => {
      try {
        await api(`/api/jobs/${job.id}`, { method: "DELETE" });
        state.jobs = state.jobs.filter((j) => j.id !== job.id);
        renderQueue();
      } catch (err) {
        showToast(err.message, "err");
      }
    });

    return card;
  }

  function connectSSE() {
    if (state.eventSource) state.eventSource.close();
    const es = new EventSource("/api/events");
    state.eventSource = es;

    es.onopen = () => {
      $("sseStatus").innerHTML = `<span class="dot dot-ok"></span> Live`;
    };

    es.onmessage = (evt) => {
      try {
        const msg = JSON.parse(evt.data);
        if (msg.type === "job_update" && msg.data) {
          upsertJob(msg.data);
          if (msg.data.status === "completed" || msg.data.status === "failed") {
            loadSystem();
            loadDirectory(state.currentPath);
          }
          if (state.activeLogJobId === msg.data.id) {
            refreshLogModal();
          }
        } else if (msg.type === "job_deleted" && msg.data) {
          state.jobs = state.jobs.filter((j) => j.id !== msg.data.id);
          renderQueue();
        } else if (msg.type === "queue_refresh") {
          loadJobs();
          loadSystem();
        }
      } catch (_) {}
    };

    es.onerror = () => {
      $("sseStatus").innerHTML = `<span class="dot dot-warn"></span> Verbinde...`;
      es.close();
      setTimeout(connectSSE, 3000);
    };
  }

  // ---------- Modals ----------
  async function openSettingsModal() {
    await loadSystem();
    const s = state.system?.settings || {};
    const e = state.system?.engines || {};
    const hw = state.system?.hardware || {};

    $("cfgMediaRoot").value = s.media_root || "";
    $("cfgOutputRoot").value = s.output_root || "";
    $("cfgMaxJobs").value = s.max_concurrent_jobs || 1;
    $("cfgDefaultEngine").value = s.default_engine || "auto";

    $("systemInfoBox").innerHTML = `
      <div><strong>HandBrakeCLI:</strong> ${escapeHtml(e.handbrake_available ? `${e.handbrake_version} (${e.handbrake_bin})` : "Nicht gefunden")}</div>
      <div><strong>FFmpeg:</strong> ${escapeHtml(e.ffmpeg_available ? `${e.ffmpeg_version} (${e.ffmpeg_bin})` : "Nicht gefunden")}</div>
      <div><strong>Hardware:</strong> ${hw.cpu_count || "?"} CPU-Kerne · Plattform: ${escapeHtml(hw.platform || "?")}</div>
      <div><strong>GPU-Passthrough:</strong> /dev/dri (Intel/AMD): ${hw.gpu?.vaapi_qsv_dri ? "Verfügbar ✓" : "Nicht erkannt"} · NVIDIA: ${hw.gpu?.nvidia_smi ? "Verfügbar ✓" : "Nicht erkannt"}</div>
    `;
    $("settingsModal").classList.remove("hidden");
  }

  async function saveSettings() {
    try {
      await api("/api/settings", {
        method: "PUT",
        body: JSON.stringify({
          media_root: $("cfgMediaRoot").value.trim(),
          output_root: $("cfgOutputRoot").value.trim(),
          max_concurrent_jobs: Number($("cfgMaxJobs").value) || 1,
          default_engine: $("cfgDefaultEngine").value,
        }),
      });
      $("settingsModal").classList.add("hidden");
      showToast("Einstellungen gespeichert", "ok");
      state.selectedFiles.clear();
      updateSelectionUI();
      await loadSystem();
      await loadDirectory("");
    } catch (err) {
      showToast(`Fehler: ${err.message}`, "err");
    }
  }

  async function openLogModal(jobId) {
    state.activeLogJobId = jobId;
    $("logModal").classList.remove("hidden");
    await refreshLogModal();
  }

  async function refreshLogModal() {
    if (!state.activeLogJobId) return;
    try {
      const job = await api(`/api/jobs/${state.activeLogJobId}`);
      $("logModalTitle").textContent = `Protokoll · ${job.filename}`;
      $("logCommand").textContent = job.command || "Noch nicht gestartet";
      $("logContent").textContent = job.log_tail || "(Keine Log-Ausgabe vorhanden)";
      const tail = $("logContent");
      tail.scrollTop = tail.scrollHeight;
    } catch (err) {
      $("logContent").textContent = `Fehler beim Laden: ${err.message}`;
    }
  }

  // ---------- Event Wiring ----------
  function bindEvents() {
    $("btnUpDir").addEventListener("click", () => {
      if (state.parentPath !== null) loadDirectory(state.parentPath);
    });
    $("btnRefreshFiles").addEventListener("click", () => loadDirectory(state.currentPath));
    $("videosOnlyToggle").addEventListener("change", () => loadDirectory(state.currentPath));
    $("fileFilterInput").addEventListener("input", renderFileTable);

    $("btnSelectAllVisible").addEventListener("click", () => {
      for (const item of getFilteredItems()) {
        if (!item.is_dir && item.is_video) {
          state.selectedFiles.set(item.path, { name: item.name, size: item.size || 0 });
        }
      }
      updateSelectionUI();
      renderFileTable();
    });

    $("btnClearSelection").addEventListener("click", () => {
      state.selectedFiles.clear();
      updateSelectionUI();
      renderFileTable();
    });

    $("btnScanRecursive").addEventListener("click", async () => {
      try {
        const res = await api("/api/files/scan", {
          method: "POST",
          body: JSON.stringify({ path: state.currentPath, recursive: true }),
        });
        for (const f of res.files || []) {
          state.selectedFiles.set(f.path, { name: f.name, size: f.size || 0 });
        }
        updateSelectionUI();
        renderFileTable();
        showToast(`${res.count} Video(s) aus Ordner & Unterordnern ausgewählt`, "ok");
      } catch (err) {
        showToast(err.message, "err");
      }
    });

    $("closeInspectorBtn").addEventListener("click", () => {
      $("videoInspector").classList.add("hidden");
    });
    $("btnLoadAudioTracks").addEventListener("click", loadInspectedAudioTracks);

    // 7 HandBrake Tabs
    document.querySelectorAll(".tab").forEach((tabBtn) => {
      tabBtn.addEventListener("click", () => {
        document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
        document.querySelectorAll(".tab-content").forEach((c) => c.classList.remove("active"));
        tabBtn.classList.add("active");
        $(`tab-${tabBtn.dataset.tab}`).classList.add("active");
      });
    });

    $("quickProfileSelect").addEventListener("change", (e) => applyQuickProfile(e.target.value));
    $("btnResetDefaults").addEventListener("click", () => {
      if (state.quickProfiles.length > 0) applyQuickProfile(state.quickProfiles[0].id);
      showToast("Standard-Einstellungen wiederhergestellt");
    });

    $("btnAddAudioTrack").addEventListener("click", () => {
      const nextNum = String(state.audioTracks.length + 1);
      state.audioTracks.push({
        source_track: nextNum,
        codec: "av_aac",
        bitrate: 160,
        mixdown: "stereo",
        samplerate: "auto",
        gain: 0,
        drc: 0,
        name: "",
      });
      renderAudioTracksTable();
      updateSummaryAndPreview();
    });

    // Listen to all settings inputs inside settings-panel
    const settingsPanel = document.querySelector(".settings-panel");
    settingsPanel.addEventListener("change", (e) => {
      if (e.target.id !== "quickProfileSelect") {
        $("quickProfileSelect").value = "custom";
      }
      syncAllConditionalUI();
    });
    settingsPanel.addEventListener("input", (e) => {
      if (e.target.id === "optRf") {
        $("quickProfileSelect").value = "custom";
        updateRfLabel();
      }
      updateSummaryAndPreview();
    });

    $("btnStartCompress").addEventListener("click", startCompression);

    // Queue filter pills
    $("jobFilterPills").querySelectorAll(".filter-pill").forEach((pill) => {
      pill.addEventListener("click", () => {
        $("jobFilterPills").querySelectorAll(".filter-pill").forEach((p) => p.classList.remove("active"));
        pill.classList.add("active");
        state.jobFilter = pill.dataset.filter;
        renderQueue();
      });
    });

    $("btnClearFinished").addEventListener("click", async () => {
      try {
        const res = await api("/api/jobs", { method: "DELETE" });
        showToast(`${res.cleared} abgeschlossene(r) Job(s) entfernt`);
        await loadJobs();
      } catch (err) {
        showToast(err.message, "err");
      }
    });

    // Modals
    $("openSettingsBtn").addEventListener("click", openSettingsModal);
    $("closeSettingsBtn").addEventListener("click", () => $("settingsModal").classList.add("hidden"));
    $("cancelSettingsBtn").addEventListener("click", () => $("settingsModal").classList.add("hidden"));
    $("saveSettingsBtn").addEventListener("click", saveSettings);

    $("closeLogBtn").addEventListener("click", () => {
      state.activeLogJobId = null;
      $("logModal").classList.add("hidden");
    });
    $("okLogBtn").addEventListener("click", () => {
      state.activeLogJobId = null;
      $("logModal").classList.add("hidden");
    });
    $("refreshLogBtn").addEventListener("click", refreshLogModal);
  }

  // ---------- Init ----------
  async function init() {
    bindEvents();
    renderAudioTracksTable();
    syncAllConditionalUI();
    updateSelectionUI();

    await loadSystem();
    await Promise.all([loadPresets(), loadDirectory(""), loadJobs()]);
    connectSSE();
  }

  init();
})();
