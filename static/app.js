/* WebBrake Frontend — Clean HandBrake Web UI with Live Original → Target Values */
(() => {
  "use strict";

  const state = {
    currentPath: "",
    parentPath: null,
    items: [],
    probeCache: new Map(), // relPath -> ffprobe metadata
    selectedFiles: new Map(), // relPath -> { name, size }
    activeVideoPath: null, // currently displayed reference video for Original -> Target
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
    pendingDelete: null, // { items: [{ path, name, size, is_dir }], recursive: boolean }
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

  function formatBitrate(bps) {
    if (!bps || bps <= 0) return null;
    if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(1)} Mbps`;
    return `${Math.round(bps / 1000)} kbps`;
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
    $("optKeepMetadata").checked = true;
    $("optPreserveTimestamps").checked = true;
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
    $("optContainer").value = o.container || "mkv";
    $("optWebOptimized").checked = Boolean(o.web_optimized);
    $("optEncoder").value = o.video_encoder || "x265_10bit";
    $("optPreset").value = o.encoder_preset || "medium";
    if (o.encoder_profile) $("optProfile").value = o.encoder_profile;
    if (o.encoder_level) $("optLevel").value = o.encoder_level;
    $("optRf").value = o.rf ?? 22;
    $("optResolution").value = o.max_resolution || "original";
    $("optFramerate").value = o.framerate || "same";
    const fpsMode = o.framerate_mode || "pfr";
    const fpsRadio = document.querySelector(`input[name="framerateMode"][value="${fpsMode}"]`);
    if (fpsRadio) fpsRadio.checked = true;
    $("optAudioMode").value = o.audio_mode || "copy";
    $("optAllAudio").checked = Boolean(o.all_audio_tracks);
    $("optSubtitleMode").value = o.subtitle_mode || "all";
    $("optIncludeChapters").checked = o.include_chapters !== false;
    $("optKeepMetadata").checked = o.keep_metadata !== false;
    $("optPreserveTimestamps").checked = o.preserve_timestamps !== false;
    if (typeof o.skip_if_larger === "boolean") $("optSkipLarger").checked = o.skip_if_larger;

    document.querySelector('input[name="qualityMode"][value="rf"]').checked = true;
    syncAllConditionalUI();
  }

  // ---------- Server File Browser & Auto-Probing ----------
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

      // Automatically batch-probe visible videos so original values appear inline!
      const uncachedVideos = state.items
        .filter((i) => !i.is_dir && i.is_video && !state.probeCache.has(i.path))
        .map((i) => i.path);
      if (uncachedVideos.length > 0) {
        batchProbeVideos(uncachedVideos);
      }
    } catch (err) {
      $("fileTableBody").innerHTML = `<tr><td colspan="4" class="empty-cell">Fehler: ${escapeHtml(err.message)}</td></tr>`;
      showToast(err.message, "err");
    }
  }

  async function batchProbeVideos(paths) {
    // Probe in chunks of 25 for fast progressive UI updates
    for (let i = 0; i < paths.length; i += 25) {
      const chunk = paths.slice(i, i + 25);
      try {
        const res = await api("/api/probe/batch", {
          method: "POST",
          body: JSON.stringify({ paths: chunk }),
        });
        const map = res.items || {};
        let updatedAny = false;
        for (const [p, meta] of Object.entries(map)) {
          state.probeCache.set(p, meta);
          updatedAny = true;
        }
        if (updatedAny) {
          renderFileTable();
          if (state.activeVideoPath && map[state.activeVideoPath]) {
            renderOriginalComparison();
          }
        }
      } catch (_) {
        break;
      }
    }
  }

  async function ensureProbed(relPath) {
    if (!relPath) return null;
    if (state.probeCache.has(relPath)) return state.probeCache.get(relPath);
    try {
      const meta = await api(`/api/probe?path=${encodeURIComponent(relPath)}`);
      state.probeCache.set(relPath, meta);
      renderFileTable();
      return meta;
    } catch (_) {
      return null;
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

  function buildInlineMetaHtml(meta) {
    if (!meta) {
      return `<div class="file-meta-row"><span class="meta-tag">Lade Original-Werte...</span></div>`;
    }
    const tags = [];
    if (meta.width && meta.height) {
      tags.push(`<span class="meta-tag">${meta.width}×${meta.height}</span>`);
    }
    if (meta.video_codec) {
      tags.push(`<span class="meta-tag meta-tag-codec">${escapeHtml(meta.video_codec.toUpperCase())}</span>`);
    }
    if (meta.fps) {
      tags.push(`<span class="meta-tag">${meta.fps} fps</span>`);
    }
    if (meta.duration) {
      tags.push(`<span class="meta-tag">${formatDuration(meta.duration)}</span>`);
    }
    const br = formatBitrate(meta.bitrate);
    if (br) {
      tags.push(`<span class="meta-tag">${escapeHtml(br)}</span>`);
    }
    if ((meta.audio_tracks || []).length > 0) {
      tags.push(`<span class="meta-tag">${meta.audio_tracks.length}× Ton</span>`);
    }
    if ((meta.subtitle_tracks || []).length > 0) {
      tags.push(`<span class="meta-tag">${meta.subtitle_tracks.length}× Sub</span>`);
    }
    return tags.length ? `<div class="file-meta-row">${tags.join("")}</div>` : "";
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
      const isActiveRef = !item.is_dir && state.activeVideoPath === item.path;
      if (isSelected) tr.classList.add("selected");
      if (isActiveRef) tr.classList.add("active-ref");

      const tdCheck = document.createElement("td");
      tdCheck.className = "col-check";
      if (!item.is_dir && item.is_video) {
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = isSelected;
        cb.addEventListener("click", (e) => e.stopPropagation());
        cb.addEventListener("change", () => toggleSelectFile(item));
        tdCheck.appendChild(cb);
      }
      tr.appendChild(tdCheck);

      const tdName = document.createElement("td");
      if (item.is_dir) {
        tdName.innerHTML = `<div class="file-name-main"><span>📁</span><span>${escapeHtml(item.name)}</span></div>`;
        tr.addEventListener("click", () => loadDirectory(item.path));
      } else {
        const extBadge = item.extension
          ? `<span class="file-ext">${escapeHtml(item.extension)}</span>`
          : "";
        const metaHtml = item.is_video ? buildInlineMetaHtml(state.probeCache.get(item.path)) : "";
        tdName.innerHTML = `
          <div class="file-name-main">${extBadge}<span>${escapeHtml(item.name)}</span></div>
          ${metaHtml}
        `;
        if (item.is_video) {
          tr.addEventListener("click", () => toggleSelectFile(item));
        }
      }
      tr.appendChild(tdName);

      const tdSize = document.createElement("td");
      tdSize.className = "col-size";
      tdSize.textContent = item.is_dir ? "Ordner" : formatBytes(item.size);
      tr.appendChild(tdSize);

      const tdDel = document.createElement("td");
      tdDel.className = "col-del";
      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "btn-row-del";
      delBtn.title = item.is_dir
        ? `Ordner „${item.name}“ inkl. Inhalt löschen`
        : `Datei „${item.name}“ vom Server löschen`;
      delBtn.textContent = "🗑";
      delBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        openDeleteModal(
          [{ path: item.path, name: item.name, size: item.size || 0, is_dir: Boolean(item.is_dir) }],
          Boolean(item.is_dir)
        );
      });
      tdDel.appendChild(delBtn);
      tr.appendChild(tdDel);

      tbody.appendChild(tr);
    }
  }

  async function setActiveReferenceVideo(relPath) {
    state.activeVideoPath = relPath;
    renderFileTable();
    if (!relPath) {
      renderOriginalComparison();
      return;
    }

    // Load thumbnail
    const thumb = $("compareThumb");
    const fallback = $("compareThumbFallback");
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

    // Render immediately if cached, else fetch probe
    renderOriginalComparison();
    if (!state.probeCache.has(relPath)) {
      await ensureProbed(relPath);
      if (state.activeVideoPath === relPath) {
        renderOriginalComparison();
      }
    }
  }

  function toggleSelectFile(item) {
    if (state.selectedFiles.has(item.path)) {
      state.selectedFiles.delete(item.path);
      if (state.activeVideoPath === item.path) {
        const nextPath = state.selectedFiles.keys().next().value || null;
        setActiveReferenceVideo(nextPath);
      }
    } else {
      state.selectedFiles.set(item.path, { name: item.name, size: item.size || 0 });
      setActiveReferenceVideo(item.path);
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

    // Populate reference-video switcher if multiple files are selected
    const switcher = $("activeVideoSelect");
    if (count > 1) {
      switcher.classList.remove("hidden");
      switcher.innerHTML = "";
      for (const [path, info] of state.selectedFiles.entries()) {
        const opt = document.createElement("option");
        opt.value = path;
        opt.textContent = info.name;
        if (path === state.activeVideoPath) opt.selected = true;
        switcher.appendChild(opt);
      }
    } else {
      switcher.classList.add("hidden");
    }

    const btn = $("btnStartCompress");
    btn.disabled = count === 0;
    btn.textContent =
      count === 0
        ? "▶ Videos zur Warteschlange hinzufügen"
        : `▶ ${count} Video${count === 1 ? "" : "s"} (${formatBytes(totalBytes)}) komprimieren`;

    $("btnDeleteSelected").disabled = count === 0;

    renderOriginalComparison();
    schedulePreviewUpdate();
  }

  // ---------- Always-Visible Original -> Target Display ----------
  const RES_LABELS = {
    original: "Original",
    "4320p": "Max. 4320p (8K)",
    "2160p": "Max. 2160p (4K)",
    "1440p": "Max. 1440p",
    "1080p": "Max. 1080p",
    "720p": "Max. 720p",
    "576p": "Max. 576p",
    "480p": "Max. 480p",
  };

  function setOrigChip(key, text) {
    document.querySelectorAll(`[data-orig="${key}"]`).forEach((el) => {
      el.textContent = text ? `Original: ${text}` : "";
    });
  }

  function renderOriginalComparison() {
    const relPath = state.activeVideoPath;
    const meta = relPath ? state.probeCache.get(relPath) : null;
    const opts = collectEncodeOptions();

    if (!relPath) {
      $("compareEmpty").classList.remove("hidden");
      $("compareLoaded").classList.add("hidden");
      ["video_codec", "bitrate", "fps", "resolution", "container", "duration", "chapters"].forEach((k) =>
        setOrigChip(k, "")
      );
      $("origAudioList").textContent = "Noch kein Video ausgewählt.";
      $("origSubsList").textContent = "Noch kein Video ausgewählt.";
      $("btnLoadAudioTracks").classList.add("hidden");
      return;
    }

    $("compareEmpty").classList.add("hidden");
    $("compareLoaded").classList.remove("hidden");

    const fileInfo = state.selectedFiles.get(relPath);
    const filename = meta?.name || fileInfo?.name || relPath;
    $("compareFilename").textContent = filename;

    if (!meta) {
      $("compareQuickStats").innerHTML = `<span class="badge badge-info">Analysiere Original-Werte...</span>`;
      $("compareGrid").innerHTML = "";
      return;
    }

    // Header quick stats (Original size, duration, total selected count)
    const quickBadges = [
      `<span class="badge badge-info">${formatBytes(meta.size)}</span>`,
      meta.duration ? `<span class="badge badge-muted">⏱ ${formatDuration(meta.duration)}</span>` : "",
      meta.chapter_count > 0 ? `<span class="badge badge-muted">${meta.chapter_count} Kapitel</span>` : "",
      state.selectedFiles.size > 1
        ? `<span class="badge badge-warn">+ ${state.selectedFiles.size - 1} weitere gewählt</span>`
        : "",
    ].filter(Boolean);
    $("compareQuickStats").innerHTML = quickBadges.join("");

    // Format Original strings
    const origExt = (meta.extension || meta.format_name || "—").toUpperCase();
    const origRes = meta.width && meta.height ? `${meta.width}×${meta.height}` : "Unbekannt";
    const origResFull = meta.aspect_ratio ? `${origRes} (${meta.aspect_ratio})` : origRes;
    const origFps = meta.fps ? `${meta.fps} fps` : "Unbekannt";
    const origCodec = (meta.video_codec || "Unbekannt").toUpperCase();
    const origBr = formatBitrate(meta.video_bitrate || meta.bitrate);
    const origVideoStr = origBr ? `${origCodec} · ${origBr}` : origCodec;
    const origAudioTracks = meta.audio_tracks || [];
    const origSubTracks = meta.subtitle_tracks || [];

    // Update inline Original chips next to EVERY form control!
    setOrigChip("container", origExt);
    setOrigChip("resolution", origResFull);
    setOrigChip("fps", origFps);
    setOrigChip("video_codec", meta.pix_fmt ? `${origCodec} (${meta.pix_fmt})` : origCodec);
    setOrigChip("bitrate", origBr || "—");
    setOrigChip("duration", meta.duration ? formatDuration(meta.duration) : "—");
    setOrigChip("chapters", `${meta.chapter_count || 0} Kapitel`);

    // Update Original Audio Box in Audio Tab
    if (origAudioTracks.length > 0) {
      $("btnLoadAudioTracks").classList.remove("hidden");
      $("origAudioList").innerHTML = origAudioTracks
        .map((a, idx) => {
          const ch = a.channel_layout || (a.channels ? `${a.channels}ch` : "");
          const sr = a.sample_rate ? `${(Number(a.sample_rate) / 1000).toFixed(1)} kHz` : "";
          const abr = formatBitrate(a.bitrate);
          const lang = a.language && a.language !== "und" ? a.language.toUpperCase() : "UND";
          const extra = [ch, sr, abr, a.title].filter(Boolean).join(" · ");
          return `<div><strong>#${idx + 1}</strong> ${escapeHtml((a.codec || "?").toUpperCase())} (${escapeHtml(lang)}) ${escapeHtml(extra)}</div>`;
        })
        .join("");
    } else {
      $("btnLoadAudioTracks").classList.add("hidden");
      $("origAudioList").textContent = "Keine Tonspur erkannt.";
    }

    // Update Original Subtitles Box in Subtitles Tab
    if (origSubTracks.length > 0) {
      $("origSubsList").innerHTML = origSubTracks
        .map((s, idx) => {
          const lang = s.language && s.language !== "und" ? s.language.toUpperCase() : "UND";
          const title = s.title ? ` · ${s.title}` : "";
          return `<div><strong>#${idx + 1}</strong> ${escapeHtml(lang)} (${escapeHtml(s.codec || "?")})${escapeHtml(title)}</div>`;
        })
        .join("");
    } else {
      $("origSubsList").textContent = "Keine eingebetteten Untertitel vorhanden.";
    }

    // Compute Target strings for Original -> Target comparison card
    const targetExt = opts.container.toUpperCase();
    const extChanged = origExt !== targetExt;

    let targetRes = "Original";
    let resChanged = false;
    if (opts.use_handbrake_preset) {
      targetRes = `Preset (${opts.handbrake_preset})`;
      resChanged = true;
    } else if (opts.max_resolution === "custom") {
      targetRes = `${opts.custom_width || "Auto"}×${opts.custom_height || "Auto"}`;
      resChanged = true;
    } else if (opts.max_resolution !== "original") {
      targetRes = RES_LABELS[opts.max_resolution] || opts.max_resolution;
      resChanged = true;
    } else {
      targetRes = `Unverändert (${origRes})`;
    }

    let targetFps = "";
    let fpsChanged = false;
    if (opts.use_handbrake_preset) {
      targetFps = "Laut Preset";
      fpsChanged = true;
    } else if (opts.framerate === "same") {
      targetFps = `Original (${origFps})`;
      fpsChanged = opts.framerate_mode === "cfr";
    } else {
      targetFps = `${opts.framerate} fps (${opts.framerate_mode.toUpperCase()})`;
      fpsChanged = String(meta.fps) !== opts.framerate;
    }

    let targetVideo = "";
    if (opts.use_handbrake_preset) {
      targetVideo = `HandBrake: ${opts.handbrake_preset}`;
    } else {
      const qual =
        opts.quality_mode === "bitrate"
          ? `${opts.video_bitrate_kbps} kbps${opts.two_pass ? " 2-Pass" : ""}`
          : `RF ${opts.rf}`;
      targetVideo = `${opts.video_encoder} · ${qual} (${opts.encoder_preset})`;
    }

    const origAudioSummary =
      origAudioTracks.length > 0
        ? `${origAudioTracks.length}× (${origAudioTracks
            .slice(0, 2)
            .map((a) => `${(a.codec || "?").toUpperCase()} ${a.channels || "?"}ch`)
            .join(", ")}${origAudioTracks.length > 2 ? "…" : ""})`
        : "Keine";

    let targetAudio = "";
    let audioChanged = true;
    if (opts.use_handbrake_preset) {
      targetAudio = "Laut Preset";
    } else if (opts.audio_tracks.length > 0) {
      targetAudio = `${opts.audio_tracks.length} Spur(en): ${opts.audio_tracks.map((t) => t.codec).join(", ")}`;
    } else if (opts.audio_mode === "copy") {
      targetAudio = opts.all_audio_tracks ? "Alle Original (Copy)" : "1. Spur Original (Copy)";
      audioChanged = false;
    } else {
      targetAudio = `${opts.audio_mode.replace("_", " ").toUpperCase()}${opts.all_audio_tracks ? " · Alle" : ""}`;
    }

    const origSubSummary = origSubTracks.length > 0 ? `${origSubTracks.length} Spur(en)` : "Keine";
    const subLabels = { none: "Keine", scan: "Foreign Scan", all: "Alle behalten", custom: `Spuren ${opts.subtitle_tracks || "—"}` };
    const targetSub = opts.use_handbrake_preset ? "Laut Preset" : subLabels[opts.subtitle_mode] || opts.subtitle_mode;

    const rows = [
      { label: "Auflösung", orig: origRes, target: targetRes, changed: resChanged },
      { label: "Framerate", orig: origFps, target: targetFps, changed: fpsChanged },
      { label: "Video-Codec & Qualität", orig: origVideoStr, target: targetVideo, changed: true },
      { label: "Container", orig: origExt, target: targetExt, changed: extChanged },
      { label: "Audio", orig: origAudioSummary, target: targetAudio, changed: audioChanged },
      { label: "Untertitel", orig: origSubSummary, target: targetSub, changed: opts.subtitle_mode !== "all" },
    ];

    $("compareGrid").innerHTML = rows
      .map(
        (r) => `
        <div class="compare-item">
          <div class="compare-label">${escapeHtml(r.label)}</div>
          <div class="compare-values">
            <span class="val-orig">${escapeHtml(r.orig)}</span>
            <span class="val-arrow">→</span>
            <span class="val-target ${r.changed ? "changed" : "same"}">${escapeHtml(r.target)}</span>
          </div>
        </div>
      `
      )
      .join("");

    // Render Jellyfin Preservation Status Bar
    const audioSafe =
      origAudioTracks.length <= 1 ||
      opts.all_audio_tracks ||
      opts.audio_tracks.length >= origAudioTracks.length;
    const hasBitmapOrAssSub = origSubTracks.some((s) =>
      ["hdmv_pgs_subtitle", "dvd_subtitle", "ass", "ssa", "pgssub", "vobsub"].includes((s.codec || "").toLowerCase())
    );
    const subSafe =
      origSubTracks.length === 0 ||
      (opts.subtitle_mode === "all" && (!hasBitmapOrAssSub || opts.container === "mkv"));
    const metaSafe = opts.include_chapters && opts.keep_metadata;
    const dateSafe = opts.preserve_timestamps;
    const allJellyfinSafe = !opts.use_handbrake_preset && audioSafe && subSafe && metaSafe && dateSafe;

    const jfChips = [
      `<span class="badge ${audioSafe ? "badge-ok" : "badge-warn"}">${audioSafe ? "✓" : "⚠"} ${
        audioSafe ? "Alle Tonspuren" : `Nur 1/${origAudioTracks.length} Tonspuren`
      }</span>`,
      `<span class="badge ${subSafe ? "badge-ok" : "badge-warn"}">${subSafe ? "✓" : "⚠"} ${
        subSafe
          ? "Untertitel OK"
          : hasBitmapOrAssSub && opts.container !== "mkv"
          ? "MKV nötig für PGS/ASS"
          : "Untertitel fehlen"
      }</span>`,
      `<span class="badge ${metaSafe ? "badge-ok" : "badge-warn"}">${metaSafe ? "✓" : "⚠"} Kapitel &amp; Metadaten</span>`,
      `<span class="badge ${dateSafe ? "badge-ok" : "badge-muted"}">${dateSafe ? "✓" : "○"} Datum stabil</span>`,
    ];

    const jfBar = $("jellyfinBar");
    jfBar.innerHTML = `
      <div class="jellyfin-chips">
        <span class="muted" style="margin:0;font-weight:650;">🎬 Jellyfin:</span>
        ${jfChips.join("")}
      </div>
      ${
        allJellyfinSafe
          ? ""
          : `<button class="btn btn-secondary btn-xs" id="btnFixJellyfin" type="button">🎬 Alles für Jellyfin behalten</button>`
      }
    `;
    jfBar.querySelector("#btnFixJellyfin")?.addEventListener("click", () => {
      $("useHbPresetToggle").checked = false;
      $("optContainer").value = "mkv";
      $("optAllAudio").checked = true;
      $("optSubtitleMode").value = "all";
      $("optIncludeChapters").checked = true;
      $("optKeepMetadata").checked = true;
      $("optPreserveTimestamps").checked = true;
      $("quickProfileSelect").value = "custom";
      syncAllConditionalUI();
      showToast("Jellyfin-Schutz aktiviert: MKV, alle Tonspuren, Untertitel, Kapitel, Metadaten & Datum", "ok");
    });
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
          renderOriginalComparison();
          schedulePreviewUpdate();
        });
      });

      card.querySelector("[data-remove]")?.addEventListener("click", () => {
        if (state.audioTracks.length > 1) {
          state.audioTracks.splice(idx, 1);
          renderAudioTracksTable();
          renderOriginalComparison();
          schedulePreviewUpdate();
        }
      });

      container.appendChild(card);
    });
  }

  function loadSourceAudioTracks() {
    const meta = state.activeVideoPath ? state.probeCache.get(state.activeVideoPath) : null;
    const tracks = meta?.audio_tracks || [];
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
    showToast(`${tracks.length} Original-Tonspur(en) übernommen`, "ok");
  }

  // ---------- Compression Settings UI ----------
  function updateRfLabel() {
    const rf = Number($("optRf").value);
    $("rfValueLabel").textContent = String(rf);
    const hint = $("rfQualityHint");
    if (rf <= 16) {
      hint.textContent = "Nahezu verlustfrei · sehr groß";
      hint.className = "badge badge-warn";
    } else if (rf <= 22) {
      hint.textContent = "Hohe Qualität · Filme & Serien";
      hint.className = "badge badge-ok";
    } else if (rf <= 27) {
      hint.textContent = "Ausgewogen · starke Verkleinerung";
      hint.className = "badge badge-info";
    } else {
      hint.textContent = "Maximale Kompression · kleiner";
      hint.className = "badge badge-warn";
    }
  }

  function syncAllConditionalUI() {
    updateRfLabel();

    const useNative = $("useHbPresetToggle").checked;
    $("hbPresetSelectWrap").classList.toggle("hidden", !useNative);
    document.querySelectorAll(".custom-only-wrap").forEach((el) => {
      el.classList.toggle("disabled-block", useNative);
    });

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

    $("customDimGroup").classList.toggle("hidden", $("optResolution").value !== "custom");
    $("customCropGroup").classList.toggle("hidden", $("optCropMode").value !== "custom");
    $("customPadGroup").classList.toggle("hidden", $("optPadMode").value !== "custom");

    const qMode = document.querySelector('input[name="qualityMode"]:checked')?.value || "rf";
    $("rfControl").classList.toggle("hidden", qMode !== "rf");
    $("bitrateControl").classList.toggle("hidden", qMode !== "bitrate");

    const useMulti = $("useMultiAudioToggle").checked;
    $("simpleAudioSection").classList.toggle("hidden", useMulti);
    $("multiAudioSection").classList.toggle("hidden", !useMulti);
    $("btnAddAudioTrack").classList.toggle("hidden", !useMulti);

    const sMode = $("optSubtitleMode").value;
    $("customSubGroup").classList.toggle("hidden", sMode !== "custom");
    $("subFlagsGroup").classList.toggle("hidden", sMode === "none" || sMode === "all");

    const oMode = $("optOutputMode").value;
    $("suffixGroup").classList.toggle("hidden", oMode === "replace");
    $("outputDirGroup").classList.toggle("hidden", oMode !== "output_dir");
    $("replaceWarning").classList.toggle("hidden", oMode !== "replace");

    renderOriginalComparison();
    schedulePreviewUpdate();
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

      container: $("optContainer").value,
      web_optimized: $("optWebOptimized").checked,
      align_av: $("optAlignAv").checked,
      ipod_atom: $("optIpodAtom").checked,
      range_mode: $("optRangeMode").value,
      range_start: $("optRangeStart").value.trim(),
      range_end: $("optRangeEnd").value.trim(),
      title_number: Number($("optTitleNumber").value) || 0,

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

      audio_mode: $("optAudioMode").value,
      all_audio_tracks: $("optAllAudio").checked,
      audio_mixdown: $("optAudioMixdown").value,
      audio_samplerate: $("optAudioSamplerate").value,
      audio_gain: Number($("optAudioGain").value) || 0,
      audio_drc: Number($("optAudioDrc").value) || 0,
      audio_tracks: useMultiAudio ? state.audioTracks : [],

      subtitle_mode: $("optSubtitleMode").value,
      subtitle_tracks: $("optSubtitleTracks").value.trim(),
      subtitle_forced: $("optSubtitleForced").checked,
      subtitle_burned: $("optSubtitleBurned").checked,
      subtitle_burn_track: burnTrackVal ? Number(burnTrackVal) : null,
      external_srt_path: $("optExternalSrt").value.trim(),
      external_srt_lang: $("optExternalSrtLang").value.trim() || "deu",

      include_chapters: $("optIncludeChapters").checked,
      keep_metadata: $("optKeepMetadata").checked,
      output_mode: $("optOutputMode").value,
      filename_suffix: $("optSuffix").value,
      output_dir: $("optOutputDir").value.trim() || null,
      skip_if_larger: $("optSkipLarger").checked,
      preserve_timestamps: $("optPreserveTimestamps").checked,
    };
  }

  function schedulePreviewUpdate() {
    if (state.previewTimer) clearTimeout(state.previewTimer);
    state.previewTimer = setTimeout(fetchCommandPreview, 240);
  }

  async function fetchCommandPreview() {
    const sample = state.activeVideoPath || "beispiel.mkv";
    try {
      const res = await api("/api/command-preview", {
        method: "POST",
        body: JSON.stringify({ sample_file: sample, options: collectEncodeOptions() }),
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
      setActiveReferenceVideo(null);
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
    if (idx >= 0) state.jobs[idx] = job;
    else state.jobs.unshift(job);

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

  // ---------- Delete Server Files / Folders ----------
  function openDeleteModal(items, recursive = false) {
    if (!items || items.length === 0) return;
    state.pendingDelete = { items, recursive };

    const hasDirs = items.some((i) => i.is_dir);
    $("deleteModalTitle").textContent =
      items.length === 1
        ? hasDirs
          ? "Ordner endgültig löschen?"
          : "Datei endgültig löschen?"
        : `${items.length} Dateien endgültig löschen?`;

    $("deleteWarningText").innerHTML = hasDirs
      ? `⚠ Achtung: Der Ordner wird <strong>inkl. aller enthaltenen Dateien, Videos, Bilder (.nfo/.jpg) und Unterordner unwiderruflich</strong> vom Server gelöscht!`
      : `⚠ Achtung: Diese Aktion löscht die ausgewählten Dateien <strong>unwiderruflich</strong> direkt von der Server-Festplatte!`;

    $("deleteFileList").innerHTML = items
      .map(
        (i) => `
        <div class="delete-file-item">
          <span>${i.is_dir ? "📁" : "🎬"} ${escapeHtml(i.path || i.name)}</span>
          <span class="muted" style="margin:0;flex-shrink:0;">${i.is_dir ? "Ordner" : formatBytes(i.size)}</span>
        </div>
      `
      )
      .join("");

    $("deleteModal").classList.remove("hidden");
  }

  function closeDeleteModal() {
    state.pendingDelete = null;
    $("deleteModal").classList.add("hidden");
  }

  async function executeDelete() {
    if (!state.pendingDelete) return;
    const { items, recursive } = state.pendingDelete;
    const btn = $("confirmDeleteBtn");
    btn.disabled = true;
    btn.textContent = "⏳ Lösche...";
    try {
      const res = await api("/api/files/delete", {
        method: "POST",
        body: JSON.stringify({
          paths: items.map((i) => i.path),
          recursive,
        }),
      });
      closeDeleteModal();

      for (const p of res.deleted || []) {
        state.selectedFiles.delete(p);
        state.probeCache.delete(p);
        if (state.activeVideoPath === p) {
          state.activeVideoPath = state.selectedFiles.keys().next().value || null;
        }
      }
      if (state.activeVideoPath && !state.selectedFiles.has(state.activeVideoPath)) {
        state.activeVideoPath = state.selectedFiles.keys().next().value || null;
      }

      if (res.deleted_count > 0) {
        showToast(
          `${res.deleted_count} Element(e) gelöscht (${formatBytes(res.freed_bytes)} freigegeben)`,
          "ok"
        );
      }
      if ((res.errors || []).length > 0) {
        const firstErr = res.errors[0];
        showToast(`Konnte ${firstErr.path} nicht löschen: ${firstErr.error}`, "err");
      }

      updateSelectionUI();
      await Promise.all([loadDirectory(state.currentPath), loadSystem()]);
    } catch (err) {
      showToast(`Löschen fehlgeschlagen: ${err.message}`, "err");
    } finally {
      btn.disabled = false;
      btn.textContent = "🗑 Endgültig löschen";
    }
  }

  // ---------- Self-Update (GitHub) ----------
  async function checkUpdate(fetchRemote = false, showFeedback = false) {
    const checkBtn = $("btnCheckUpdate");
    if (checkBtn) checkBtn.disabled = true;
    try {
      const data = await api(`/api/update/status?fetch=${fetchRemote ? "true" : "false"}`);
      renderUpdateStatus(data);
      if (showFeedback) {
        if (data.error) showToast(data.error, "err");
        else if (data.update_available)
          showToast(`${data.commits_behind} neue(s) Update(s) auf GitHub verfügbar!`, "ok");
        else showToast("WebBrake ist bereits aktuell ✓", "ok");
      }
      return data;
    } catch (err) {
      if (showFeedback) showToast(`Update-Prüfung fehlgeschlagen: ${err.message}`, "err");
      return null;
    } finally {
      if (checkBtn) checkBtn.disabled = false;
    }
  }

  function renderUpdateStatus(data) {
    if (!data) return;
    const headerBtn = $("headerUpdateBtn");
    const applyBtn = $("btnApplyUpdate");
    const verEl = $("updateVersionInfo");
    const detailEl = $("updateStatusDetail");

    if (data.local_commit) {
      verEl.textContent = `Version ${data.local_commit} (${data.branch || "main"}) — ${data.local_message || ""}`;
    } else {
      verEl.textContent = "Keine Git-Version erkannt";
    }

    if (data.update_available) {
      headerBtn.classList.remove("hidden");
      headerBtn.textContent = `⬆ Update (${data.commits_behind})`;
      if (data.can_self_update) {
        applyBtn.classList.remove("hidden");
      }
      const commitsHtml = (data.incoming_commits || [])
        .map((c) => `<li>${escapeHtml(c)}</li>`)
        .join("");
      detailEl.innerHTML = `
        <span class="badge badge-ok">⬆ ${data.commits_behind} neue(r) Commit(s) verfügbar (Ziel: ${escapeHtml(data.remote_commit || "")})</span>
        ${commitsHtml ? `<ul class="update-commits-list">${commitsHtml}</ul>` : ""}
      `;
    } else {
      headerBtn.classList.add("hidden");
      applyBtn.classList.add("hidden");
      if (data.error) {
        detailEl.innerHTML = `<span class="badge badge-warn">${escapeHtml(data.error)}</span>`;
      } else {
        detailEl.innerHTML = `<span class="badge badge-info">✓ Auf dem neuesten Stand</span>`;
      }
    }
  }

  async function waitForServerAndReload() {
    for (let attempt = 0; attempt < 30; attempt++) {
      await new Promise((r) => setTimeout(r, 1500));
      try {
        const res = await fetch("/api/system", { cache: "no-store" });
        if (res.ok) {
          window.location.reload();
          return;
        }
      } catch (_) {}
    }
    showToast("Server antwortet noch nicht — bitte Seite manuell neu laden.", "err");
  }

  async function triggerUpdate(force = false) {
    const applyBtn = $("btnApplyUpdate");
    applyBtn.disabled = true;
    applyBtn.textContent = "⏳ Aktualisiere...";
    try {
      const res = await fetch("/api/update/apply", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ force }),
      });
      if (res.status === 409) {
        const err = await res.json().catch(() => ({}));
        const ok = window.confirm(
          `${err.detail || "Es laufen aktive Kodierungen."}\n\nTrotzdem jetzt updaten und neu starten?`
        );
        if (ok) {
          return await triggerUpdate(true);
        }
        return;
      }
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.detail || `HTTP ${res.status}`);
      }
      const data = await res.json();
      showToast(data.message, "ok");
      $("updateStatusDetail").innerHTML = `<span class="badge badge-warn">🔄 ${escapeHtml(data.message)}</span>`;
      if (data.restarting) {
        await waitForServerAndReload();
      } else {
        await checkUpdate(false, false);
      }
    } catch (err) {
      showToast(`Update fehlgeschlagen: ${err.message}`, "err");
    } finally {
      applyBtn.disabled = false;
      applyBtn.textContent = "⬆ Updaten & Neustart";
    }
  }

  async function runIntelGpuSetup() {
    const btn = $("btnSetupIntelGpu");
    const outBox = $("gpuSetupOutput");
    btn.disabled = true;
    btn.textContent = "⏳ Installiere & teste (~30s)...";
    outBox.classList.remove("hidden");
    outBox.textContent = "Aktiviere non-free Repo und installiere Intel-Treiber im LXC...";
    try {
      const res = await api("/api/gpu/setup", { method: "POST" });
      outBox.textContent = res.output || "Fertig.";
      if (res.ok) {
        showToast("Intel GPU-Treiber installiert & getestet!", "ok");
      } else {
        showToast("GPU-Setup meldete einen Fehler (siehe Ausgabe)", "err");
      }
      await openSettingsModal();
    } catch (err) {
      outBox.textContent = `Fehler: ${err.message}`;
      showToast(err.message, "err");
    } finally {
      btn.disabled = false;
      btn.textContent = "🔧 Intel GPU-Treiber installieren & testen";
    }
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

    const gpu = hw.gpu || {};
    const driStatus = gpu.render_node_accessible
      ? `✓ /dev/dri/renderD128 lesbar${gpu.vaapi_driver ? ` (${gpu.vaapi_driver})` : ""}`
      : gpu.render_node_exists
      ? "⚠ /dev/dri/renderD128 vorhanden, aber keine Berechtigung"
      : "✕ /dev/dri/renderD128 fehlt (Proxmox GPU-Passthrough nicht aktiv)";
    const encodeCodecs = (gpu.vaapi_encode_codecs || []).length
      ? gpu.vaapi_encode_codecs.join(", ")
      : "Keine (Treiber fehlt oder vainfo nicht installiert)";
    const hbGpu = (e.handbrake_gpu_encoders || []).join(", ") || "Keine";
    const ffGpu = (e.ffmpeg_gpu_encoders || []).join(", ") || "Keine";

    $("systemInfoBox").innerHTML = `
      <div><strong>HandBrakeCLI:</strong> ${escapeHtml(e.handbrake_available ? `${e.handbrake_version} (${e.handbrake_bin})` : "Nicht gefunden")}</div>
      <div><strong>FFmpeg:</strong> ${escapeHtml(e.ffmpeg_available ? `${e.ffmpeg_version} (${e.ffmpeg_bin})` : "Nicht gefunden")}</div>
      <div><strong>Hardware:</strong> ${hw.cpu_count || "?"} CPU-Kerne · Plattform: ${escapeHtml(hw.platform || "?")}</div>
      <div><strong>Intel/AMD GPU:</strong> ${escapeHtml(driStatus)}</div>
      <div><strong>Hardware-Encode (VAAPI):</strong> ${escapeHtml(encodeCodecs)}</div>
      <div><strong>GPU-Encoder:</strong> HandBrake: ${escapeHtml(hbGpu)} · FFmpeg: ${escapeHtml(ffGpu)}</div>
      <div><strong>NVIDIA:</strong> ${gpu.nvidia_smi ? "Verfügbar ✓" : "Nicht erkannt"}</div>
    `;
    $("settingsModal").classList.remove("hidden");
    checkUpdate(true, false);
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
      state.probeCache.clear();
      setActiveReferenceVideo(null);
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
      let firstAdded = null;
      for (const item of getFilteredItems()) {
        if (!item.is_dir && item.is_video) {
          state.selectedFiles.set(item.path, { name: item.name, size: item.size || 0 });
          if (!firstAdded) firstAdded = item.path;
        }
      }
      if (!state.activeVideoPath && firstAdded) setActiveReferenceVideo(firstAdded);
      updateSelectionUI();
      renderFileTable();
    });

    $("btnClearSelection").addEventListener("click", () => {
      state.selectedFiles.clear();
      setActiveReferenceVideo(null);
      updateSelectionUI();
      renderFileTable();
    });

    $("btnDeleteSelected").addEventListener("click", () => {
      const items = [];
      for (const [path, info] of state.selectedFiles.entries()) {
        items.push({ path, name: info.name, size: info.size || 0, is_dir: false });
      }
      if (items.length > 0) openDeleteModal(items, false);
    });

    $("closeDeleteBtn").addEventListener("click", closeDeleteModal);
    $("cancelDeleteBtn").addEventListener("click", closeDeleteModal);
    $("confirmDeleteBtn").addEventListener("click", executeDelete);

    $("btnScanRecursive").addEventListener("click", async () => {
      try {
        const res = await api("/api/files/scan", {
          method: "POST",
          body: JSON.stringify({ path: state.currentPath, recursive: true }),
        });
        let first = null;
        for (const f of res.files || []) {
          state.selectedFiles.set(f.path, { name: f.name, size: f.size || 0 });
          if (!first) first = f.path;
        }
        if (!state.activeVideoPath && first) setActiveReferenceVideo(first);
        updateSelectionUI();
        renderFileTable();
        showToast(`${res.count} Video(s) aus Ordner & Unterordnern ausgewählt`, "ok");
      } catch (err) {
        showToast(err.message, "err");
      }
    });

    $("activeVideoSelect").addEventListener("change", (e) => {
      setActiveReferenceVideo(e.target.value);
    });

    $("btnLoadAudioTracks").addEventListener("click", loadSourceAudioTracks);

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
      renderOriginalComparison();
      schedulePreviewUpdate();
    });

    const settingsPanel = document.querySelector(".settings-panel");
    settingsPanel.addEventListener("change", (e) => {
      if (e.target.id === "activeVideoSelect") return;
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
      renderOriginalComparison();
      schedulePreviewUpdate();
    });

    $("btnStartCompress").addEventListener("click", startCompression);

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

    $("headerUpdateBtn").addEventListener("click", openSettingsModal);
    $("btnCheckUpdate").addEventListener("click", () => checkUpdate(true, true));
    $("btnApplyUpdate").addEventListener("click", () => triggerUpdate(false));
    $("btnSetupIntelGpu").addEventListener("click", runIntelGpuSetup);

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
    checkUpdate(true, false);
    connectSSE();
  }

  init();
})();
