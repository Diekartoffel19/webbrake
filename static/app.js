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
    audioFilter: {
      excludeTracks: new Set(),
      keepLangs: new Set(),
      excludeLangs: new Set(),
      lastNonNoneMode: "copy",
    },
    subFilter: {
      excludeTracks: new Set(),
      keepLangs: new Set(),
      excludeLangs: new Set(),
    },
    system: null,
    lastUpdateStatus: null,
    updateInProgress: false,
    jobs: [],
    stats: null,
    jobFilter: "all",
    activeLogJobId: null,
    pendingDelete: null, // { items: [{ path, name, size, is_dir }], recursive: boolean }
    eventSource: null,
    previewTimer: null,
  };

  const LANG_ALIASES = {
    de: "deu", deu: "deu", ger: "deu", german: "deu", deutsch: "deu",
    en: "eng", eng: "eng", english: "eng", englisch: "eng",
    fr: "fra", fra: "fra", fre: "fra", french: "fra",
    es: "spa", spa: "spa", spanish: "spa",
    it: "ita", ita: "ita", italian: "ita",
    ja: "jpn", jpn: "jpn", japanese: "jpn",
    ru: "rus", rus: "rus", russian: "rus",
    zh: "zho", zho: "zho", chi: "zho", chinese: "zho",
    nl: "nld", nld: "nld", dut: "nld", dutch: "nld",
    pl: "pol", pol: "pol", polish: "pol",
    pt: "por", por: "por", portuguese: "por",
    tr: "tur", tur: "tur", turkish: "tur",
    ko: "kor", kor: "kor", korean: "kor",
    ar: "ara", ara: "ara", arabic: "ara",
    cs: "ces", ces: "ces", cze: "ces",
    el: "ell", ell: "ell", gre: "ell",
    hu: "hun", hun: "hun",
    sv: "swe", swe: "swe",
    da: "dan", dan: "dan",
    fi: "fin", fin: "fin",
    no: "nor", nor: "nor", nb: "nor", nob: "nor",
    uk: "ukr", ukr: "ukr",
    hi: "hin", hin: "hin",
    th: "tha", tha: "tha",
    vi: "vie", vie: "vie",
    id: "ind", ind: "ind",
    ro: "ron", ron: "ron", rum: "ron",
    hr: "hrv", hrv: "hrv",
    sr: "srp", srp: "srp",
    bg: "bul", bul: "bul",
    und: "und", "": "und",
  };

  const LANG_LABELS = {
    deu: "Deutsch",
    eng: "Englisch",
    fra: "Französisch",
    spa: "Spanisch",
    ita: "Italienisch",
    jpn: "Japanisch",
    rus: "Russisch",
    tur: "Türkisch",
    pol: "Polnisch",
    nld: "Niederländisch",
    por: "Portugiesisch",
    zho: "Chinesisch",
    kor: "Koreanisch",
    ara: "Arabisch",
    ces: "Tschechisch",
    hun: "Ungarisch",
    swe: "Schwedisch",
    dan: "Dänisch",
    fin: "Finnisch",
    nor: "Norwegisch",
    ukr: "Ukrainisch",
    ell: "Griechisch",
    hin: "Hindi",
    tha: "Thailändisch",
    vie: "Vietnamesisch",
    ron: "Rumänisch",
    hrv: "Kroatisch",
    srp: "Serbisch",
    bul: "Bulgarisch",
    und: "Unbekannt",
  };

  const COMMON_BATCH_LANGS = ["deu", "eng", "jpn", "fra", "spa", "ita", "rus", "tur", "pol"];

  function normalizeLang(code) {
    const raw = String(code || "").trim().toLowerCase();
    if (!raw) return "und";
    if (LANG_ALIASES[raw]) return LANG_ALIASES[raw];
    const base = raw.split(/[-_]/)[0];
    return LANG_ALIASES[base] || raw;
  }

  function formatLangDisplay(code) {
    const norm = normalizeLang(code);
    const name = LANG_LABELS[norm];
    return name ? `${norm.toUpperCase()} · ${name}` : norm.toUpperCase();
  }

  function parseTrackNumsJs(raw) {
    if (!raw || !String(raw).trim()) return [];
    const out = [];
    const seen = new Set();
    for (const tok of String(raw).split(",")) {
      const p = tok.trim();
      if (!p) continue;
      if (p.includes("-")) {
        const [a, b] = p.split("-", 2).map((x) => x.trim());
        if (/^\d+$/.test(a) && /^\d+$/.test(b)) {
          const s = Number(a);
          const e = Math.min(99, Number(b));
          for (let n = s; n <= e; n++) {
            if (n > 0 && !seen.has(n)) {
              seen.add(n);
              out.push(n);
            }
          }
        }
      } else if (/^\d+$/.test(p)) {
        const n = Number(p);
        if (n > 0 && !seen.has(n)) {
          seen.add(n);
          out.push(n);
        }
      }
    }
    return out;
  }

  function switchTab(tabName) {
    document.querySelectorAll(".tab").forEach((t) => {
      t.classList.toggle("active", t.dataset.tab === tabName);
    });
    document.querySelectorAll(".tab-content").forEach((c) => {
      c.classList.toggle("active", c.id === `tab-${tabName}`);
    });
  }

  function getKeptAudioSet(tracks) {
    const total = (tracks || []).length;
    if (total === 0) return new Set();
    if ($("useMultiAudioToggle").checked) {
      const s = new Set();
      for (const t of state.audioTracks) {
        const n = Number(String(t.source_track || "").trim());
        if (n >= 1 && n <= total) s.add(n);
      }
      return s;
    }
    if ($("optAudioMode").value === "none") return new Set();

    const allAudio = $("optAllAudio").checked;
    const { excludeTracks, keepLangs, excludeLangs } = state.audioFilter;
    const hasFilter = excludeTracks.size > 0 || keepLangs.size > 0 || excludeLangs.size > 0;
    if (!hasFilter) {
      return allAudio ? new Set(tracks.map((_, i) => i + 1)) : new Set([1]);
    }

    let candidates =
      allAudio || keepLangs.size > 0 || excludeLangs.size > 0
        ? tracks.map((_, i) => i + 1)
        : [1];

    candidates = candidates.filter((n) => !excludeTracks.has(n));
    if (keepLangs.size > 0) {
      candidates = candidates.filter((n) => keepLangs.has(normalizeLang(tracks[n - 1]?.language)));
    }
    if (excludeLangs.size > 0) {
      candidates = candidates.filter((n) => !excludeLangs.has(normalizeLang(tracks[n - 1]?.language)));
    }
    if (candidates.length === 0 && keepLangs.size > 0) {
      for (let n = 1; n <= total; n++) {
        if (!excludeTracks.has(n) && !excludeLangs.has(normalizeLang(tracks[n - 1]?.language))) {
          candidates = [n];
          break;
        }
      }
    }
    return new Set(candidates);
  }

  function getKeptSubSet(tracks) {
    const total = (tracks || []).length;
    if (total === 0) return new Set();
    const sMode = $("optSubtitleMode").value;
    if (sMode === "none" || sMode === "scan") return new Set();

    const { excludeTracks, keepLangs, excludeLangs } = state.subFilter;
    let candidates =
      sMode === "custom"
        ? parseTrackNumsJs($("optSubtitleTracks").value).filter((n) => n >= 1 && n <= total)
        : tracks.map((_, i) => i + 1);

    candidates = candidates.filter((n) => !excludeTracks.has(n));
    if (keepLangs.size > 0) {
      candidates = candidates.filter((n) => keepLangs.has(normalizeLang(tracks[n - 1]?.language)));
    }
    if (excludeLangs.size > 0) {
      candidates = candidates.filter((n) => !excludeLangs.has(normalizeLang(tracks[n - 1]?.language)));
    }
    return new Set(candidates);
  }

  function isLangKeptInFilter(filterObj, modeIsNone, langCode) {
    if (modeIsNone) return false;
    const norm = normalizeLang(langCode);
    if (filterObj.excludeLangs.has(norm)) return false;
    if (filterObj.keepLangs.size > 0 && !filterObj.keepLangs.has(norm)) return false;
    return true;
  }

  function markCustomProfile() {
    $("quickProfileSelect").value = "custom";
  }

  function toggleAudioTrack(idx1, tracks) {
    markCustomProfile();
    if ($("useMultiAudioToggle").checked) {
      const existingIdx = state.audioTracks.findIndex(
        (t) => Number(String(t.source_track || "").trim()) === idx1
      );
      if (existingIdx >= 0) {
        if (state.audioTracks.length > 1) {
          state.audioTracks.splice(existingIdx, 1);
        } else {
          $("useMultiAudioToggle").checked = false;
          $("optAudioMode").value = "none";
        }
      } else {
        const src = tracks[idx1 - 1] || {};
        const preferCopy = $("optAudioMode").value === "copy";
        state.audioTracks.push({
          source_track: String(idx1),
          codec: preferCopy ? "copy" : "av_aac",
          bitrate: (src.channels || 2) > 2 ? 320 : 160,
          mixdown: (src.channels || 2) >= 6 ? "5point1" : "stereo",
          samplerate: "auto",
          gain: 0,
          drc: 0,
          name: src.title || (src.language && src.language !== "und" ? src.language.toUpperCase() : ""),
        });
      }
      renderAudioTracksTable();
      syncAllConditionalUI();
      return;
    }

    const kept = getKeptAudioSet(tracks);
    const f = state.audioFilter;
    const lang = normalizeLang(tracks[idx1 - 1]?.language);

    if (kept.has(idx1)) {
      // Mark track idx1 for deletion
      if (kept.size === 1) {
        if ($("optAudioMode").value !== "none") f.lastNonNoneMode = $("optAudioMode").value;
        $("optAudioMode").value = "none";
      } else {
        $("optAllAudio").checked = true;
      }
      f.excludeTracks.add(idx1);
    } else {
      // Restore track idx1 to kept
      if ($("optAudioMode").value === "none") {
        $("optAudioMode").value = f.lastNonNoneMode || "copy";
        $("optAllAudio").checked = true;
        f.keepLangs.clear();
        f.excludeLangs.clear();
        f.excludeTracks = new Set(tracks.map((_, i) => i + 1).filter((n) => n !== idx1));
      } else {
        if (!$("optAllAudio").checked) {
          $("optAllAudio").checked = true;
          for (let n = 2; n <= tracks.length; n++) {
            if (n !== idx1) f.excludeTracks.add(n);
          }
        }
        f.excludeTracks.delete(idx1);
        if (f.excludeLangs.has(lang)) {
          f.excludeLangs.delete(lang);
          tracks.forEach((t, i) => {
            const n = i + 1;
            if (n !== idx1 && normalizeLang(t.language) === lang) f.excludeTracks.add(n);
          });
        }
        if (f.keepLangs.size > 0 && !f.keepLangs.has(lang)) {
          f.keepLangs.add(lang);
          tracks.forEach((t, i) => {
            const n = i + 1;
            if (n !== idx1 && normalizeLang(t.language) === lang) f.excludeTracks.add(n);
          });
        }
      }
    }
    syncAllConditionalUI();
  }

  function toggleSubTrack(idx1, tracks) {
    markCustomProfile();
    const kept = getKeptSubSet(tracks);
    const f = state.subFilter;
    const lang = normalizeLang(tracks[idx1 - 1]?.language);
    const sMode = $("optSubtitleMode").value;

    if (kept.has(idx1)) {
      // Mark subtitle track idx1 for deletion
      if (sMode === "custom") {
        const next = parseTrackNumsJs($("optSubtitleTracks").value).filter((n) => n !== idx1);
        $("optSubtitleTracks").value = next.join(",");
        if (next.length === 0) $("optSubtitleMode").value = "none";
      } else if (kept.size === 1) {
        $("optSubtitleMode").value = "none";
        f.excludeTracks.add(idx1);
      } else {
        $("optSubtitleMode").value = "all";
        f.excludeTracks.add(idx1);
      }
    } else {
      // Restore subtitle track idx1 to kept
      if (sMode === "none" || sMode === "scan") {
        $("optSubtitleMode").value = "all";
        f.keepLangs.clear();
        f.excludeLangs.clear();
        f.excludeTracks = new Set(tracks.map((_, i) => i + 1).filter((n) => n !== idx1));
      } else if (sMode === "custom") {
        const cur = new Set(parseTrackNumsJs($("optSubtitleTracks").value));
        cur.add(idx1);
        $("optSubtitleTracks").value = Array.from(cur).sort((a, b) => a - b).join(",");
        f.excludeTracks.delete(idx1);
      } else {
        f.excludeTracks.delete(idx1);
        if (f.excludeLangs.has(lang)) {
          f.excludeLangs.delete(lang);
          tracks.forEach((t, i) => {
            const n = i + 1;
            if (n !== idx1 && normalizeLang(t.language) === lang) f.excludeTracks.add(n);
          });
        }
        if (f.keepLangs.size > 0 && !f.keepLangs.has(lang)) {
          f.keepLangs.add(lang);
          tracks.forEach((t, i) => {
            const n = i + 1;
            if (n !== idx1 && normalizeLang(t.language) === lang) f.excludeTracks.add(n);
          });
        }
      }
    }
    syncAllConditionalUI();
  }

  function toggleAudioLang(langCode) {
    markCustomProfile();
    $("useMultiAudioToggle").checked = false;
    const norm = normalizeLang(langCode);
    const f = state.audioFilter;

    if ($("optAudioMode").value === "none") {
      $("optAudioMode").value = f.lastNonNoneMode || "copy";
      $("optAllAudio").checked = true;
      f.excludeTracks.clear();
      f.excludeLangs.clear();
      f.keepLangs = new Set([norm]);
      syncAllConditionalUI();
      return;
    }

    $("optAllAudio").checked = true;
    // Remove per-track overrides for this language so the language toggle applies cleanly
    const activeMeta = state.activeVideoPath ? state.probeCache.get(state.activeVideoPath) : null;
    (activeMeta?.audio_tracks || []).forEach((t, idx) => {
      if (normalizeLang(t.language) === norm) f.excludeTracks.delete(idx + 1);
    });

    if (f.keepLangs.size > 0) {
      if (f.keepLangs.has(norm)) {
        f.keepLangs.delete(norm);
        if (f.keepLangs.size === 0) {
          f.lastNonNoneMode = $("optAudioMode").value;
          $("optAudioMode").value = "none";
        }
      } else {
        f.keepLangs.add(norm);
      }
    } else {
      if (f.excludeLangs.has(norm)) f.excludeLangs.delete(norm);
      else f.excludeLangs.add(norm);
    }
    syncAllConditionalUI();
  }

  function toggleSubLang(langCode) {
    markCustomProfile();
    const norm = normalizeLang(langCode);
    const f = state.subFilter;

    if ($("optSubtitleMode").value === "none" || $("optSubtitleMode").value === "scan") {
      $("optSubtitleMode").value = "all";
      f.excludeTracks.clear();
      f.excludeLangs.clear();
      f.keepLangs = new Set([norm]);
      syncAllConditionalUI();
      return;
    }

    if ($("optSubtitleMode").value === "custom") {
      $("optSubtitleMode").value = "all";
      $("optSubtitleTracks").value = "";
    }

    const activeMeta = state.activeVideoPath ? state.probeCache.get(state.activeVideoPath) : null;
    (activeMeta?.subtitle_tracks || []).forEach((t, idx) => {
      if (normalizeLang(t.language) === norm) f.excludeTracks.delete(idx + 1);
    });

    if (f.keepLangs.size > 0) {
      if (f.keepLangs.has(norm)) {
        f.keepLangs.delete(norm);
        if (f.keepLangs.size === 0) $("optSubtitleMode").value = "none";
      } else {
        f.keepLangs.add(norm);
      }
    } else {
      if (f.excludeLangs.has(norm)) f.excludeLangs.delete(norm);
      else f.excludeLangs.add(norm);
    }
    syncAllConditionalUI();
  }

  function setAudioQuickFilter(preset) {
    markCustomProfile();
    $("useMultiAudioToggle").checked = false;
    const f = state.audioFilter;
    f.excludeTracks.clear();
    f.keepLangs.clear();
    f.excludeLangs.clear();

    if (preset === "none") {
      if ($("optAudioMode").value !== "none") f.lastNonNoneMode = $("optAudioMode").value;
      $("optAudioMode").value = "none";
    } else {
      if ($("optAudioMode").value === "none") {
        $("optAudioMode").value = f.lastNonNoneMode || "copy";
      }
      $("optAllAudio").checked = true;
      if (preset === "de") f.keepLangs = new Set(["deu"]);
      else if (preset === "deen") f.keepLangs = new Set(["deu", "eng"]);
    }
    syncAllConditionalUI();
  }

  function setSubQuickFilter(preset) {
    markCustomProfile();
    const f = state.subFilter;
    f.excludeTracks.clear();
    f.keepLangs.clear();
    f.excludeLangs.clear();
    $("optSubtitleTracks").value = "";

    if (preset === "none") {
      $("optSubtitleMode").value = "none";
    } else {
      $("optSubtitleMode").value = "all";
      if (preset === "de") f.keepLangs = new Set(["deu"]);
      else if (preset === "deen") f.keepLangs = new Set(["deu", "eng"]);
    }
    syncAllConditionalUI();
  }

  function collectDetectedLanguages(trackKey) {
    const counts = new Map();
    const paths = state.selectedFiles.size > 0
      ? Array.from(state.selectedFiles.keys())
      : (state.activeVideoPath ? [state.activeVideoPath] : []);
    for (const p of paths) {
      const m = state.probeCache.get(p);
      if (!m) continue;
      for (const t of m[trackKey] || []) {
        const norm = normalizeLang(t.language);
        counts.set(norm, (counts.get(norm) || 0) + 1);
      }
    }
    if (counts.size === 0) {
      for (const code of COMMON_BATCH_LANGS) counts.set(code, 0);
    }
    return counts;
  }

  function estimateSourceAudioBytesJs(track, dur) {
    if (track.size_bytes && track.size_bytes > 0) return track.size_bytes;
    if (track.bitrate && track.bitrate > 0 && dur > 0) return Math.round((track.bitrate * dur) / 8);
    const codec = String(track.codec || "").toLowerCase();
    const ch = Number(track.channels || 2);
    let kbps = ch >= 6 ? 256 : 160;
    if (["truehd", "mlp", "pcm_s16le", "pcm_s24le", "flac"].includes(codec)) kbps = ch >= 6 ? 2600 : 1000;
    else if (codec.includes("dts")) kbps = ch >= 6 ? 1509 : 768;
    else if (codec === "eac3" || codec === "ac3") kbps = ch >= 6 ? 448 : 192;
    return Math.round((kbps * 1000 * Math.max(1, dur)) / 8);
  }

  function estimateSourceSubBytesJs(track, dur) {
    if (track.size_bytes && track.size_bytes > 0) return track.size_bytes;
    const codec = String(track.codec || "").toLowerCase();
    const kbps = ["hdmv_pgs_subtitle", "pgssub", "dvd_subtitle", "vobsub"].includes(codec) ? 32 : 0.8;
    return Math.round((kbps * 1000 * Math.max(1, dur)) / 8);
  }

  function estimateClientFinalSizeBytes(meta, opts) {
    const inputSize = Number(meta?.size || 0);
    if (!meta || inputSize <= 0) return null;

    const rawDur = Number(meta.duration || 0);
    let effDur = rawDur;
    if (rawDur > 0 && opts.range_mode === "seconds" && opts.range_end) {
      const req = Number(opts.range_end);
      if (req > 0) effDur = Math.min(rawDur, req);
    }
    const durRatio = rawDur > 0 && effDur > 0 ? effDur / rawDur : 1;

    const srcAudio = meta.audio_tracks || [];
    const srcSubs = meta.subtitle_tracks || [];
    const origAudioList = rawDur > 0 ? srcAudio.map((t) => estimateSourceAudioBytesJs(t, rawDur)) : [];
    const origAudioTotal = Math.min(
      Math.round(inputSize * 0.75),
      origAudioList.reduce((a, b) => a + b, 0)
    );
    const origSubList = rawDur > 0 ? srcSubs.map((s) => estimateSourceSubBytesJs(s, rawDur)) : [];
    const origSubTotal = Math.min(
      Math.round(inputSize * 0.2),
      origSubList.reduce((a, b) => a + b, 0)
    );

    // Target Audio
    let targetAudioBytes = 0;
    if (opts.use_handbrake_preset) {
      targetAudioBytes = effDur > 0 ? Math.round((160000 * effDur) / 8) : Math.round(inputSize * 0.04);
    } else if (opts.audio_tracks && opts.audio_tracks.length > 0) {
      for (const cfg of opts.audio_tracks) {
        if (String(cfg.codec).startsWith("copy")) {
          const tIdx = Math.max(0, (Number(cfg.source_track) || 1) - 1);
          if (tIdx < origAudioList.length) targetAudioBytes += Math.round(origAudioList[tIdx] * durRatio);
          else if (effDur > 0) targetAudioBytes += Math.round((384000 * effDur) / 8);
        } else if (String(cfg.codec).startsWith("flac")) {
          if (effDur > 0) targetAudioBytes += Math.round((900000 * effDur) / 8);
        } else if (effDur > 0) {
          targetAudioBytes += Math.round(((Number(cfg.bitrate) || 160) * 1000 * effDur) / 8);
        }
      }
    } else if (opts.audio_mode !== "none") {
      const keptSet = getKeptAudioSet(srcAudio);
      if (keptSet.size > 0 || srcAudio.length === 0) {
        const count = srcAudio.length > 0 ? keptSet.size : 1;
        if (opts.audio_mode === "copy") {
          if (origAudioList.length > 0) {
            for (const idx1 of keptSet) {
              if (idx1 >= 1 && idx1 <= origAudioList.length) {
                targetAudioBytes += Math.round(origAudioList[idx1 - 1] * durRatio);
              }
            }
          } else if (effDur > 0) {
            targetAudioBytes = Math.round((256000 * count * effDur) / 8);
          }
        } else {
          const kbpsMap = { aac_128: 128, aac_192: 192, opus_128: 128, ac3_384: 384 };
          const kbps = kbpsMap[opts.audio_mode] || 160;
          targetAudioBytes =
            effDur > 0
              ? Math.round((kbps * 1000 * count * effDur) / 8)
              : Math.round(inputSize * 0.04 * count * durRatio);
        }
      }
    }

    // Target Subtitles
    let targetSubBytes = 0;
    if (!opts.use_handbrake_preset && origSubList.length > 0) {
      if (opts.subtitle_mode === "scan") {
        targetSubBytes = Math.round(origSubTotal * 0.25 * durRatio);
      } else {
        const keptSubs = getKeptSubSet(srcSubs);
        for (const idx1 of keptSubs) {
          if (idx1 >= 1 && idx1 <= origSubList.length) {
            targetSubBytes += Math.round(origSubList[idx1 - 1] * durRatio);
          }
        }
      }
    }

    // Target Video
    const origVideoBytes = Math.max(Math.round(inputSize * 0.15), inputSize - origAudioTotal - origSubTotal);
    let targetVideoBytes = 0;
    if (!opts.use_handbrake_preset && opts.quality_mode === "bitrate" && effDur > 0) {
      targetVideoBytes = Math.round(((opts.video_bitrate_kbps || 2500) * 1000 * effDur) / 8);
    } else {
      const enc = opts.use_handbrake_preset ? "x264" : opts.video_encoder;
      const effMap = {
        svt_av1: 0.45, svt_av1_10bit: 0.44, qsv_av1: 0.52, vaapi_av1: 0.53, nvenc_av1: 0.50,
        x265: 0.56, x265_10bit: 0.54, x265_12bit: 0.55, qsv_h265: 0.65, vaapi_h265: 0.66, nvenc_h265: 0.64,
        VP9: 0.62, x264: 0.94, x264_10bit: 0.92, qsv_h264: 1.03, vaapi_h264: 1.05, nvenc_h264: 1.02,
        VP8: 1.08, mpeg4: 1.35, mpeg2: 1.70,
      };
      const targetEff = effMap[enc] || 0.60;
      const srcCodec = String(meta.video_codec || "").toLowerCase();
      const srcEff = srcCodec.includes("av1")
        ? 0.48
        : ["hevc", "h265", "vp9"].includes(srcCodec)
        ? 0.60
        : ["mpeg2video", "mpeg4", "msmpeg4v3", "vc1", "wmv3"].includes(srcCodec)
        ? 1.55
        : 1.0;

      const neutralRf = enc.includes("av1") ? 28.0 : enc.includes("265") || enc === "VP9" ? 23.0 : 21.0;
      const rf = opts.use_handbrake_preset ? 22.0 : Number(opts.rf ?? 24);
      const rfFactor = Math.pow(2.0, (neutralRf - rf) / 6.0);

      let resFactor = 1.0;
      const origW = Number(meta.width || 0);
      const origH = Number(meta.height || 0);
      const boundsMap = {
        "4320p": [7680, 4320], "2160p": [3840, 2160], "1440p": [2560, 1440],
        "1080p": [1920, 1080], "720p": [1280, 720], "576p": [1024, 576], "480p": [854, 480],
      };
      const maxRes = opts.use_handbrake_preset ? "1080p" : opts.max_resolution;
      if (origW > 0 && origH > 0) {
        let bw = origW;
        let bh = origH;
        if (maxRes === "custom") {
          bw = opts.custom_width || origW;
          bh = opts.custom_height || origH;
        } else if (boundsMap[maxRes]) {
          [bw, bh] = boundsMap[maxRes];
        }
        const scale = Math.min(1.0, bw / origW, bh / origH);
        if (scale < 1.0) resFactor = Math.pow(scale * scale, 0.85);
      }

      let fpsFactor = 1.0;
      const origFps = Number(meta.fps || 0);
      const tfpsOpt = opts.use_handbrake_preset ? "30" : opts.framerate;
      if (origFps > 0 && tfpsOpt !== "same") {
        const tfps = Number(tfpsOpt);
        if (tfps > 0 && tfps < origFps) fpsFactor = Math.pow(tfps / origFps, 0.75);
      }

      const presetMap = {
        ultrafast: 1.22, superfast: 1.14, veryfast: 1.08, faster: 1.04, fast: 1.02,
        medium: 1.0, slow: 0.95, slower: 0.92, veryslow: 0.90, placebo: 0.89,
      };
      const presetFactor = presetMap[opts.use_handbrake_preset ? "fast" : opts.encoder_preset] || 1.0;

      let baseVideoBytes = origVideoBytes * durRatio;
      if (origW > 0 && origH > 0 && rawDur > 0) {
        const origBps = (origVideoBytes * 8.0) / rawDur;
        const refBps = origW * origH * (origFps > 0 ? origFps : 24.0) * 0.10 * srcEff;
        const blendedBps = Math.sqrt(Math.max(1.0, origBps) * Math.max(1.0, refBps));
        baseVideoBytes = (blendedBps * effDur) / 8.0;
      }
      targetVideoBytes = Math.round(
        baseVideoBytes * (targetEff / srcEff) * rfFactor * resFactor * fpsFactor * presetFactor
      );
    }

    const overhead = Math.round((targetVideoBytes + targetAudioBytes + targetSubBytes) * 0.006) + 32768;
    return Math.max(65536, targetVideoBytes + targetAudioBytes + targetSubBytes + overhead);
  }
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
    state.audioFilter.excludeTracks.clear();
    state.audioFilter.keepLangs.clear();
    state.audioFilter.excludeLangs.clear();
    state.audioFilter.lastNonNoneMode = "copy";

    $("optSubtitleTracks").value = "";
    $("optSubtitleBurnTrack").value = "";
    $("optSubtitleForced").checked = false;
    $("optSubtitleBurned").checked = false;
    $("optExternalSrt").value = "";
    $("optExternalSrtLang").value = "deu";
    state.subFilter.excludeTracks.clear();
    state.subFilter.keepLangs.clear();
    state.subFilter.excludeLangs.clear();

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

  function renderLangFilterBar(barEl, trackKey, filterObj, modeIsNone, onToggleLang) {
    const langCounts = collectDetectedLanguages(trackKey);
    barEl.innerHTML = "";
    const label = document.createElement("span");
    label.className = "lang-filter-title";
    label.textContent = "Sprachen (klicken zum Löschen/Behalten):";
    barEl.appendChild(label);

    for (const [code, cnt] of langCounts.entries()) {
      const kept = isLangKeptInFilter(filterObj, modeIsNone, code);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `lang-chip ${kept ? "" : "is-deleted"}`;
      const disp = LANG_LABELS[code] ? `${code.toUpperCase()} (${LANG_LABELS[code]})` : code.toUpperCase();
      const countSuffix = cnt > 0 ? ` · ${cnt}` : "";
      btn.textContent = `${kept ? "✓" : "🗑"} ${disp}${countSuffix}`;
      btn.title = kept
        ? `Klicken, um alle ${disp}-Spuren zu löschen`
        : `Klicken, um ${disp}-Spuren wieder zu behalten`;
      btn.addEventListener("click", () => onToggleLang(code));
      barEl.appendChild(btn);
    }
  }

  function updateTabBadge(elId, keptCount, totalCount, hasActiveFilter) {
    const el = $(elId);
    if (!el) return;
    if (totalCount > 0) {
      const deletedCount = totalCount - keptCount;
      el.classList.remove("hidden");
      el.classList.toggle("has-del", deletedCount > 0);
      el.textContent = deletedCount > 0 ? `${keptCount}/${totalCount}` : `${totalCount}`;
    } else if (hasActiveFilter) {
      el.classList.remove("hidden");
      el.classList.add("has-del");
      el.textContent = "Filter";
    } else {
      el.classList.add("hidden");
    }
  }

  function renderTrackPickers(meta) {
    const origAudioTracks = meta?.audio_tracks || [];
    const origSubTracks = meta?.subtitle_tracks || [];
    const audioNone = !$("useMultiAudioToggle").checked && $("optAudioMode").value === "none";
    const subNone = $("optSubtitleMode").value === "none";

    // Language filter bars (always usable, even across multi-file folder selections!)
    renderLangFilterBar($("audioLangBar"), "audio_tracks", state.audioFilter, audioNone, toggleAudioLang);
    renderLangFilterBar($("subLangBar"), "subtitle_tracks", state.subFilter, subNone, toggleSubLang);

    const keptAudio = getKeptAudioSet(origAudioTracks);
    const keptSubs = getKeptSubSet(origSubTracks);

    const hasAudioLangRule =
      audioNone ||
      state.audioFilter.keepLangs.size > 0 ||
      state.audioFilter.excludeLangs.size > 0 ||
      state.audioFilter.excludeTracks.size > 0;
    const hasSubLangRule =
      subNone ||
      state.subFilter.keepLangs.size > 0 ||
      state.subFilter.excludeLangs.size > 0 ||
      state.subFilter.excludeTracks.size > 0;

    updateTabBadge("tabBadgeAudio", keptAudio.size, origAudioTracks.length, hasAudioLangRule);
    updateTabBadge("tabBadgeSubs", keptSubs.size, origSubTracks.length, hasSubLangRule);

    // Update counters in Audio & Subtitles headers
    const audioCounter = $("audioTrackCounter");
    if (origAudioTracks.length > 0) {
      const delA = origAudioTracks.length - keptAudio.size;
      audioCounter.textContent =
        delA > 0
          ? `${keptAudio.size} behalten · ${delA} gelöscht`
          : `Alle ${origAudioTracks.length} behalten`;
      audioCounter.className = `badge ${delA > 0 ? "badge-warn" : "badge-ok"}`;
    } else {
      audioCounter.textContent = audioNone
        ? "Alle gelöscht"
        : state.audioFilter.keepLangs.size > 0
        ? `Nur ${Array.from(state.audioFilter.keepLangs).map((c) => c.toUpperCase()).join(", ")}`
        : state.audioFilter.excludeLangs.size > 0
        ? `Ohne ${Array.from(state.audioFilter.excludeLangs).map((c) => c.toUpperCase()).join(", ")}`
        : "Alle behalten";
      audioCounter.className = `badge ${hasAudioLangRule ? "badge-warn" : "badge-info"}`;
    }

    const subCounter = $("subTrackCounter");
    if ($("optSubtitleMode").value === "scan") {
      subCounter.textContent = "Foreign Audio Scan";
      subCounter.className = "badge badge-info";
    } else if (origSubTracks.length > 0) {
      const delS = origSubTracks.length - keptSubs.size;
      subCounter.textContent =
        delS > 0
          ? `${keptSubs.size} behalten · ${delS} gelöscht`
          : `Alle ${origSubTracks.length} behalten`;
      subCounter.className = `badge ${delS > 0 ? "badge-warn" : "badge-ok"}`;
    } else {
      subCounter.textContent = subNone
        ? "Alle gelöscht"
        : state.subFilter.keepLangs.size > 0
        ? `Nur ${Array.from(state.subFilter.keepLangs).map((c) => c.toUpperCase()).join(", ")}`
        : state.subFilter.excludeLangs.size > 0
        ? `Ohne ${Array.from(state.subFilter.excludeLangs).map((c) => c.toUpperCase()).join(", ")}`
        : "Alle behalten";
      subCounter.className = `badge ${hasSubLangRule ? "badge-warn" : "badge-info"}`;
    }

    // Audio Track Rows
    const audioListEl = $("origAudioList");
    if (!meta) {
      $("btnLoadAudioTracks").classList.add("hidden");
      audioListEl.textContent =
        "Noch kein Video ausgewählt — wähle links ein Video oder klicke oben auf Sprachen für ganze Ordner.";
    } else if (origAudioTracks.length === 0) {
      $("btnLoadAudioTracks").classList.add("hidden");
      audioListEl.textContent = "Keine Tonspur in dieser Datei vorhanden.";
    } else {
      $("btnLoadAudioTracks").classList.remove("hidden");
      audioListEl.innerHTML = "";
      const dur = Number(meta.duration || 0);
      origAudioTracks.forEach((a, idx) => {
        const idx1 = idx + 1;
        const isKept = keptAudio.has(idx1);
        const row = document.createElement("div");
        row.className = `track-pick-row ${isKept ? "is-kept" : "is-deleted"}`;

        const ch = a.channel_layout || (a.channels ? `${a.channels}ch` : "");
        const abr = formatBitrate(a.bitrate);
        const estBytes = a.size_bytes || (dur > 0 ? estimateSourceAudioBytesJs(a, dur) : 0);
        const sizeStr = estBytes > 0 ? `${a.size_bytes ? "" : "~"}${formatBytes(estBytes)}` : "";
        const specs = [(a.codec || "?").toUpperCase(), ch, abr, sizeStr, a.title ? `„${a.title}“` : ""]
          .filter(Boolean)
          .join(" · ");

        const flags = [];
        if (a.default) flags.push("Standard");
        if (a.forced) flags.push("Forced");
        if (a.comment) flags.push("Kommentar");
        if (a.hearing_impaired) flags.push("SDH");
        const flagsHtml = flags.map((fl) => `<span class="track-flag">${escapeHtml(fl)}</span>`).join("");

        row.innerHTML = `
          <div class="track-pick-left">
            <input type="checkbox" ${isKept ? "checked" : ""} aria-label="Tonspur #${idx1}" />
            <span class="track-num-badge">#${idx1}</span>
            <span class="track-lang-badge">${escapeHtml(formatLangDisplay(a.language))}</span>
            <span class="track-pick-specs">${escapeHtml(specs)}</span>
            ${flagsHtml}
          </div>
          <button type="button" class="track-toggle-btn">${isKept ? "🗑 Löschen" : "↩ Behalten"}</button>
        `;
        row.addEventListener("click", (e) => {
          e.preventDefault();
          toggleAudioTrack(idx1, origAudioTracks);
        });
        audioListEl.appendChild(row);
      });
    }

    // Subtitle Track Rows
    const subListEl = $("origSubsList");
    if (!meta) {
      subListEl.textContent =
        "Noch kein Video ausgewählt — wähle links ein Video oder klicke oben auf Sprachen für ganze Ordner.";
    } else if (origSubTracks.length === 0) {
      subListEl.textContent = "Keine eingebetteten Untertitel in dieser Datei vorhanden.";
    } else {
      subListEl.innerHTML = "";
      origSubTracks.forEach((s, idx) => {
        const idx1 = idx + 1;
        const isKept = keptSubs.has(idx1);
        const row = document.createElement("div");
        row.className = `track-pick-row ${isKept ? "is-kept" : "is-deleted"}`;

        const sizeStr = s.size_bytes > 0 ? formatBytes(s.size_bytes) : "";
        const specs = [(s.codec || "?").toUpperCase(), sizeStr, s.title ? `„${s.title}“` : ""]
          .filter(Boolean)
          .join(" · ");

        const flags = [];
        if (s.default) flags.push("Standard");
        if (s.forced) flags.push("Forced");
        if (s.hearing_impaired) flags.push("SDH");
        if (s.comment) flags.push("Kommentar");
        const flagsHtml = flags.map((fl) => `<span class="track-flag">${escapeHtml(fl)}</span>`).join("");

        row.innerHTML = `
          <div class="track-pick-left">
            <input type="checkbox" ${isKept ? "checked" : ""} aria-label="Untertitel #${idx1}" />
            <span class="track-num-badge">#${idx1}</span>
            <span class="track-lang-badge">${escapeHtml(formatLangDisplay(s.language))}</span>
            <span class="track-pick-specs">${escapeHtml(specs)}</span>
            ${flagsHtml}
          </div>
          <button type="button" class="track-toggle-btn">${isKept ? "🗑 Löschen" : "↩ Behalten"}</button>
        `;
        row.addEventListener("click", (e) => {
          e.preventDefault();
          toggleSubTrack(idx1, origSubTracks);
        });
        subListEl.appendChild(row);
      });
    }

    // Quick inline track chips right inside Step 2 Overview Card!
    const quickPanel = $("quickTracksPanel");
    if (!meta || (origAudioTracks.length === 0 && origSubTracks.length === 0)) {
      quickPanel.classList.add("hidden");
      quickPanel.innerHTML = "";
      return;
    }

    quickPanel.classList.remove("hidden");
    quickPanel.innerHTML = "";

    if (origAudioTracks.length > 0) {
      const aRow = document.createElement("div");
      aRow.className = "quick-tracks-row";
      const aLbl = document.createElement("span");
      aLbl.className = "quick-tracks-label";
      aLbl.textContent = "🔊 Tonspuren:";
      aLbl.title = "Zum Audio-Tab wechseln";
      aLbl.addEventListener("click", () => switchTab("audio"));
      aRow.appendChild(aLbl);

      const aChips = document.createElement("div");
      aChips.className = "quick-tracks-chips";
      origAudioTracks.forEach((a, idx) => {
        const idx1 = idx + 1;
        const isKept = keptAudio.has(idx1);
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = `quick-track-chip ${isKept ? "" : "is-deleted"}`;
        const lang = normalizeLang(a.language).toUpperCase();
        const ch = a.channels ? ` ${a.channels}ch` : "";
        const extra = a.comment ? " Komm." : a.forced ? " Forced" : "";
        chip.textContent = `${isKept ? "✓" : "🗑"} #${idx1} ${lang} · ${(a.codec || "?").toUpperCase()}${ch}${extra}`;
        chip.title = isKept ? `Klicken um Tonspur #${idx1} zu löschen` : `Klicken um Tonspur #${idx1} zu behalten`;
        chip.addEventListener("click", () => toggleAudioTrack(idx1, origAudioTracks));
        aChips.appendChild(chip);
      });

      if (origAudioTracks.length > 1) {
        const deEnBtn = document.createElement("button");
        deEnBtn.type = "button";
        deEnBtn.className = "quick-track-action";
        deEnBtn.textContent = "Nur DE+EN";
        deEnBtn.addEventListener("click", () => setAudioQuickFilter("deen"));
        aChips.appendChild(deEnBtn);
      }
      aRow.appendChild(aChips);
      quickPanel.appendChild(aRow);
    }

    if (origSubTracks.length > 0) {
      const sRow = document.createElement("div");
      sRow.className = "quick-tracks-row";
      const sLbl = document.createElement("span");
      sLbl.className = "quick-tracks-label";
      sLbl.textContent = "💬 Untertitel:";
      sLbl.title = "Zum Untertitel-Tab wechseln";
      sLbl.addEventListener("click", () => switchTab("subtitles"));
      sRow.appendChild(sLbl);

      const sChips = document.createElement("div");
      sChips.className = "quick-tracks-chips";
      const maxInlineSubs = 10;
      origSubTracks.slice(0, maxInlineSubs).forEach((s, idx) => {
        const idx1 = idx + 1;
        const isKept = keptSubs.has(idx1);
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = `quick-track-chip ${isKept ? "" : "is-deleted"}`;
        const lang = normalizeLang(s.language).toUpperCase();
        const extra = s.forced ? " Forced" : s.hearing_impaired ? " SDH" : "";
        chip.textContent = `${isKept ? "✓" : "🗑"} #${idx1} ${lang}${extra}`;
        chip.title = `${(s.codec || "?").toUpperCase()}${s.title ? " · " + s.title : ""} — Klicken zum ${isKept ? "Löschen" : "Behalten"}`;
        chip.addEventListener("click", () => toggleSubTrack(idx1, origSubTracks));
        sChips.appendChild(chip);
      });

      if (origSubTracks.length > maxInlineSubs) {
        const moreBtn = document.createElement("button");
        moreBtn.type = "button";
        moreBtn.className = "quick-track-action";
        moreBtn.textContent = `+${origSubTracks.length - maxInlineSubs} weitere…`;
        moreBtn.addEventListener("click", () => switchTab("subtitles"));
        sChips.appendChild(moreBtn);
      }

      const deEnSubBtn = document.createElement("button");
      deEnSubBtn.type = "button";
      deEnSubBtn.className = "quick-track-action";
      deEnSubBtn.textContent = "Nur DE+EN";
      deEnSubBtn.addEventListener("click", () => setSubQuickFilter("deen"));
      sChips.appendChild(deEnSubBtn);

      const dropSubBtn = document.createElement("button");
      dropSubBtn.type = "button";
      dropSubBtn.className = "quick-track-action";
      dropSubBtn.textContent = "🗑 Alle weg";
      dropSubBtn.addEventListener("click", () => setSubQuickFilter("none"));
      sChips.appendChild(dropSubBtn);

      sRow.appendChild(sChips);
      quickPanel.appendChild(sRow);
    }
  }

  function renderOriginalComparison() {
    const relPath = state.activeVideoPath;
    const meta = relPath ? state.probeCache.get(relPath) : null;
    const opts = collectEncodeOptions();

    renderTrackPickers(meta);

    if (!relPath) {
      $("compareEmpty").classList.remove("hidden");
      $("compareLoaded").classList.add("hidden");
      ["video_codec", "bitrate", "fps", "resolution", "container", "duration", "chapters"].forEach((k) =>
        setOrigChip(k, "")
      );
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

    const estFinalBytes = estimateClientFinalSizeBytes(meta, opts);
    let estBadgeHtml = "";
    if (estFinalBytes && meta.size > 0) {
      const savedPct = Math.round(((meta.size - estFinalBytes) / meta.size) * 100);
      const cls = savedPct >= 0 ? "badge-ok" : "badge-warn";
      const signStr = savedPct >= 0 ? `-${savedPct}%` : `+${Math.abs(savedPct)}%`;
      estBadgeHtml = `<span class="badge ${cls}" title="Geschätzte Dateigröße am Ende">→ Am Schluss: ~${formatBytes(estFinalBytes)} (${signStr})</span>`;
    }

    // Header quick stats (Original size, estimated final size, duration, total selected count)
    const quickBadges = [
      `<span class="badge badge-info">Original: ${formatBytes(meta.size)}</span>`,
      estBadgeHtml,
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

    const keptAudio = getKeptAudioSet(origAudioTracks);
    const deletedAudioCount = Math.max(0, origAudioTracks.length - keptAudio.size);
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
    } else if (origAudioTracks.length === 0) {
      targetAudio = "Keine";
      audioChanged = false;
    } else if (keptAudio.size === 0 || opts.audio_mode === "none") {
      targetAudio = `Alle ${origAudioTracks.length} gelöscht (Stumm)`;
    } else if (opts.audio_tracks.length > 0) {
      targetAudio = `${opts.audio_tracks.length} Spur(en): ${opts.audio_tracks.map((t) => t.codec).join(", ")}`;
    } else {
      const codecTxt = opts.audio_mode === "copy" ? "Copy" : opts.audio_mode.replace("_", " ").toUpperCase();
      if (deletedAudioCount > 0) {
        targetAudio = `${keptAudio.size} behalten (${codecTxt}) · ${deletedAudioCount} gelöscht`;
      } else {
        targetAudio = `Alle ${origAudioTracks.length} (${codecTxt})`;
        audioChanged = opts.audio_mode !== "copy";
      }
    }

    const keptSubs = getKeptSubSet(origSubTracks);
    const deletedSubCount = Math.max(0, origSubTracks.length - keptSubs.size);
    const origSubSummary = origSubTracks.length > 0 ? `${origSubTracks.length} Spur(en)` : "Keine";
    let targetSub = "";
    let subChanged = false;
    if (opts.use_handbrake_preset) {
      targetSub = "Laut Preset";
      subChanged = true;
    } else if (origSubTracks.length === 0) {
      targetSub = "Keine";
    } else if (opts.subtitle_mode === "scan") {
      targetSub = "Foreign Scan";
      subChanged = true;
    } else if (keptSubs.size === 0 || opts.subtitle_mode === "none") {
      targetSub = `Alle ${origSubTracks.length} gelöscht`;
      subChanged = true;
    } else if (deletedSubCount > 0) {
      targetSub = `${keptSubs.size} behalten · ${deletedSubCount} gelöscht`;
      subChanged = true;
    } else {
      targetSub = `Alle ${origSubTracks.length} behalten`;
    }

    const rows = [
      { label: "Auflösung", orig: origRes, target: targetRes, changed: resChanged },
      { label: "Framerate", orig: origFps, target: targetFps, changed: fpsChanged },
      { label: "Video-Codec & Qualität", orig: origVideoStr, target: targetVideo, changed: true },
      { label: "Container", orig: origExt, target: targetExt, changed: extChanged },
      { label: "Audio (Klick → Details)", orig: origAudioSummary, target: targetAudio, changed: audioChanged, gotoTab: "audio" },
      { label: "Untertitel (Klick → Details)", orig: origSubSummary, target: targetSub, changed: subChanged, gotoTab: "subtitles" },
    ];

    $("compareGrid").innerHTML = rows
      .map(
        (r) => `
        <div class="compare-item" ${r.gotoTab ? `data-goto-tab="${r.gotoTab}" style="cursor:pointer;"` : ""}>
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

    $("compareGrid").querySelectorAll("[data-goto-tab]").forEach((el) => {
      el.addEventListener("click", () => switchTab(el.dataset.gotoTab));
    });

    // Render Jellyfin Preservation Status Bar
    const userFilteredAudio =
      state.audioFilter.excludeTracks.size > 0 ||
      state.audioFilter.keepLangs.size > 0 ||
      state.audioFilter.excludeLangs.size > 0 ||
      opts.audio_mode === "none";
    const audioSafe =
      origAudioTracks.length <= 1 ||
      keptAudio.size >= origAudioTracks.length ||
      userFilteredAudio;

    const keptBitmapOrAss = origSubTracks.some(
      (s, idx) =>
        keptSubs.has(idx + 1) &&
        ["hdmv_pgs_subtitle", "dvd_subtitle", "ass", "ssa", "pgssub", "vobsub"].includes(
          (s.codec || "").toLowerCase()
        )
    );
    const subContainerProblem = keptBitmapOrAss && opts.container !== "mkv";
    const userFilteredSubs =
      state.subFilter.excludeTracks.size > 0 ||
      state.subFilter.keepLangs.size > 0 ||
      state.subFilter.excludeLangs.size > 0 ||
      opts.subtitle_mode === "none";
    const subSafe = origSubTracks.length === 0 || (!subContainerProblem && (keptSubs.size === origSubTracks.length || userFilteredSubs));

    const metaSafe = opts.include_chapters && opts.keep_metadata;
    const dateSafe = opts.preserve_timestamps;
    const allJellyfinSafe = !opts.use_handbrake_preset && audioSafe && subSafe && metaSafe && dateSafe;

    const jfAudioBadge =
      deletedAudioCount > 0 && userFilteredAudio
        ? `<span class="badge badge-info">🔊 ${keptAudio.size}/${origAudioTracks.length} Ton (${deletedAudioCount} gelöscht)</span>`
        : `<span class="badge ${audioSafe ? "badge-ok" : "badge-warn"}">${audioSafe ? "✓" : "⚠"} ${
            audioSafe ? "Alle Tonspuren" : `Nur ${keptAudio.size}/${origAudioTracks.length} Tonspuren`
          }</span>`;

    const jfSubBadge = subContainerProblem
      ? `<span class="badge badge-warn">⚠ MKV nötig für PGS/ASS</span>`
      : deletedSubCount > 0 && userFilteredSubs
      ? `<span class="badge badge-info">💬 ${keptSubs.size}/${origSubTracks.length} Subs (${deletedSubCount} gelöscht)</span>`
      : `<span class="badge ${subSafe ? "badge-ok" : "badge-warn"}">${subSafe ? "✓" : "⚠"} ${
          subSafe ? "Untertitel OK" : "Untertitel fehlen"
        }</span>`;

    const jfChips = [
      jfAudioBadge,
      jfSubBadge,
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
      if ($("optAudioMode").value === "none") $("optAudioMode").value = "copy";
      $("optAllAudio").checked = true;
      if ($("optSubtitleMode").value !== "all" && !userFilteredSubs) $("optSubtitleMode").value = "all";
      $("optIncludeChapters").checked = true;
      $("optKeepMetadata").checked = true;
      $("optPreserveTimestamps").checked = true;
      $("quickProfileSelect").value = "custom";
      syncAllConditionalUI();
      showToast("Jellyfin-Schutz aktiviert: MKV, Kapitel, Metadaten & Original-Datum", "ok");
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
    const kept = getKeptAudioSet(tracks);
    const chosenIndices = kept.size > 0 ? Array.from(kept) : tracks.map((_, idx) => idx + 1);
    const preferCopy = $("optAudioMode").value === "copy";

    state.audioTracks = chosenIndices.map((idx1) => {
      const t = tracks[idx1 - 1] || {};
      return {
        source_track: String(idx1),
        codec: preferCopy ? "copy" : "av_aac",
        bitrate: (t.channels || 2) > 2 ? 320 : 160,
        mixdown: (t.channels || 2) >= 6 ? "5point1" : "stereo",
        samplerate: "auto",
        gain: 0,
        drc: 0,
        name: t.title || (t.language && t.language !== "und" ? t.language.toUpperCase() : ""),
      };
    });
    $("useMultiAudioToggle").checked = true;
    renderAudioTracksTable();
    syncAllConditionalUI();
    showToast(`${state.audioTracks.length} behaltene Tonspur(en) in Tabelle übernommen`, "ok");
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
      audio_exclude_tracks: Array.from(state.audioFilter.excludeTracks).sort((a, b) => a - b).join(","),
      audio_keep_langs: Array.from(state.audioFilter.keepLangs),
      audio_exclude_langs: Array.from(state.audioFilter.excludeLangs),
      audio_fallback_first: true,
      audio_mixdown: $("optAudioMixdown").value,
      audio_samplerate: $("optAudioSamplerate").value,
      audio_gain: Number($("optAudioGain").value) || 0,
      audio_drc: Number($("optAudioDrc").value) || 0,
      audio_tracks: useMultiAudio ? state.audioTracks : [],

      subtitle_mode: $("optSubtitleMode").value,
      subtitle_tracks: $("optSubtitleTracks").value.trim(),
      subtitle_exclude_tracks: Array.from(state.subFilter.excludeTracks).sort((a, b) => a - b).join(","),
      subtitle_keep_langs: Array.from(state.subFilter.keepLangs),
      subtitle_exclude_langs: Array.from(state.subFilter.excludeLangs),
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

  function buildJobSizeStripHtml(job) {
    const origStr = formatBytes(job.input_size);

    if (job.status === "running") {
      const curBytes = job.current_output_size;
      const curStr = curBytes != null && curBytes > 0 ? formatBytes(curBytes) : "0 B";
      let estValStr = "Berechne…";
      let estBadge = "";
      if (job.estimated_output_size != null && job.estimated_output_size > 0) {
        estValStr = `~${formatBytes(job.estimated_output_size)}`;
        if (job.estimated_saved_percent != null) {
          const smaller = job.estimated_saved_percent >= 0;
          const pctTxt = `${smaller ? "-" : "+"}${Math.abs(job.estimated_saved_percent)}%`;
          estBadge = `<span class="badge ${smaller ? "badge-ok" : "badge-warn"}">ca. ${escapeHtml(pctTxt)}</span>`;
        }
      }
      return `
        <div class="job-size-strip">
          <div class="size-metric">
            <span class="size-metric-label">Original</span>
            <strong class="size-metric-val">${escapeHtml(origStr)}</strong>
          </div>
          <span class="size-sep">·</span>
          <div class="size-metric size-metric-live">
            <span class="size-metric-label">Aktuell (live)</span>
            <strong class="size-metric-val">${escapeHtml(curStr)}</strong>
          </div>
          <span class="size-sep">→</span>
          <div class="size-metric size-metric-est">
            <span class="size-metric-label">Am Schluss (ca.)</span>
            <strong class="size-metric-val">${escapeHtml(estValStr)}</strong>
          </div>
          ${estBadge}
        </div>
      `;
    }

    if (job.status === "queued" && job.estimated_output_size != null && job.estimated_output_size > 0) {
      let estBadge = "";
      if (job.estimated_saved_percent != null) {
        const smaller = job.estimated_saved_percent >= 0;
        const pctTxt = `${smaller ? "-" : "+"}${Math.abs(job.estimated_saved_percent)}%`;
        estBadge = `<span class="badge ${smaller ? "badge-ok" : "badge-warn"}">ca. ${escapeHtml(pctTxt)}</span>`;
      }
      return `
        <div class="job-size-strip">
          <div class="size-metric">
            <span class="size-metric-label">Original</span>
            <strong class="size-metric-val">${escapeHtml(origStr)}</strong>
          </div>
          <span class="size-sep">→</span>
          <div class="size-metric size-metric-est">
            <span class="size-metric-label">Am Schluss (geschätzt)</span>
            <strong class="size-metric-val">~${escapeHtml(formatBytes(job.estimated_output_size))}</strong>
          </div>
          ${estBadge}
        </div>
      `;
    }

    if (job.status === "completed" && job.output_size != null) {
      if (job.skipped_larger) {
        const attempted =
          job.current_output_size && job.current_output_size > job.input_size
            ? ` (Ergebnis wäre ${formatBytes(job.current_output_size)} gewesen)`
            : "";
        return `
          <div class="job-size-strip">
            <div class="size-metric">
              <span class="size-metric-label">Original behalten</span>
              <strong class="size-metric-val">${escapeHtml(origStr)}</strong>
            </div>
            <span class="badge badge-warn">Übersprungen${escapeHtml(attempted)}</span>
          </div>
        `;
      }
      const smaller = (job.saved_percent ?? 0) >= 0;
      const pctTxt =
        job.saved_percent != null
          ? `${smaller ? "-" : "+"}${Math.abs(job.saved_percent)}%`
          : "";
      const savedBytesTxt =
        job.saved_bytes != null && job.saved_bytes > 0 ? ` (-${formatBytes(job.saved_bytes)})` : "";
      return `
        <div class="job-size-strip">
          <div class="size-metric">
            <span class="size-metric-label">Original</span>
            <strong class="size-metric-val">${escapeHtml(origStr)}</strong>
          </div>
          <span class="size-sep">→</span>
          <div class="size-metric size-metric-done">
            <span class="size-metric-label">Endgröße</span>
            <strong class="size-metric-val">${escapeHtml(formatBytes(job.output_size))}</strong>
          </div>
          ${pctTxt ? `<span class="badge ${smaller ? "badge-ok" : "badge-warn"}">${escapeHtml(pctTxt + savedBytesTxt)}</span>` : ""}
        </div>
      `;
    }

    return `
      <div class="job-size-strip">
        <div class="size-metric">
          <span class="size-metric-label">Original</span>
          <strong class="size-metric-val">${escapeHtml(origStr)}</strong>
        </div>
      </div>
    `;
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
      ${buildJobSizeStripHtml(job)}
      <div class="job-meta-row">
        <div class="job-meta-left">
          ${job.note ? `<span>${escapeHtml(job.note)}</span>` : ""}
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
        } else if (msg.type === "update_event" && msg.data) {
          if (msg.data.state === "downloading") {
            openUpdateProgressModal({
              source: "auto",
              beforeCommit: msg.data.before_commit,
              targetCommit: msg.data.remote_commit,
            });
          } else if (msg.data.state === "restarting") {
            openUpdateProgressModal({
              source: msg.data.source || "auto",
              beforeCommit: msg.data.before_commit,
              targetCommit: msg.data.after_commit,
            });
            waitForServerAndReload({
              oldBootId: msg.data.boot_id || state.lastUpdateStatus?.boot_id || null,
              beforeCommit: msg.data.before_commit,
              targetCommit: msg.data.after_commit,
              afterMessage: msg.data.after_message,
              source: msg.data.source || "auto",
            });
          } else if (msg.data.state === "waiting_for_idle") {
            showToast(msg.data.message || "⬆ Update bereit — warte auf laufende Jobs", "info");
            checkUpdate(false, false);
          }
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

  function formatCheckTimestamp(epochSec) {
    if (!epochSec) return null;
    try {
      const d = new Date(epochSec * 1000);
      return d.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
    } catch (_) {
      return null;
    }
  }

  function formatDateTime(epochSec) {
    if (!epochSec) return null;
    try {
      const d = new Date(epochSec * 1000);
      return d.toLocaleString("de-DE", {
        day: "2-digit",
        month: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      });
    } catch (_) {
      return null;
    }
  }

  function showUpdateDoneBanner(info) {
    if (!info || !info.after_commit) return;
    const banner = $("updateDoneBanner");
    const textEl = $("updateDoneText");
    const srcLabel = info.source === "auto" ? "Auto-Update" : "Update";
    const fromPart = info.before_commit ? ` (vorher ${info.before_commit})` : "";
    const msgPart = info.after_message ? ` — „${info.after_message}“` : "";
    textEl.innerHTML = `<strong>${escapeHtml(srcLabel)} fertig!</strong> WebBrake läuft jetzt auf Version <code>${escapeHtml(info.after_commit)}</code>${escapeHtml(fromPart)}${escapeHtml(msgPart)}`;
    banner.classList.remove("hidden");
  }

  function checkPostUpdateCompletion(data) {
    if (!data || !data.local_commit) return;
    const currentCommit = data.local_commit;

    // 1. Direct reload right after live update modal completed
    try {
      const rawPending = sessionStorage.getItem("webbrake_just_updated");
      if (rawPending) {
        sessionStorage.removeItem("webbrake_just_updated");
        const parsed = JSON.parse(rawPending);
        localStorage.setItem("webbrake_known_commit", currentCommit);
        showUpdateDoneBanner({
          before_commit: parsed.before_commit,
          after_commit: currentCommit,
          after_message: data.local_message || parsed.after_message,
          source: parsed.source || "manual",
        });
        return;
      }
    } catch (_) {}

    // 2. Background Auto-Update completed while browser tab was closed
    try {
      const prevKnown = localStorage.getItem("webbrake_known_commit");
      if (prevKnown && prevKnown !== currentCommit) {
        const lastInst = data.last_installed_update;
        showUpdateDoneBanner({
          before_commit: lastInst?.before_commit || prevKnown,
          after_commit: currentCommit,
          after_message: data.local_message || lastInst?.after_message,
          source: lastInst?.source || "auto",
        });
      }
      localStorage.setItem("webbrake_known_commit", currentCommit);
    } catch (_) {}
  }

  function setUpdateStepState(stepId, iconId, descId, status, descText) {
    const stepEl = $(stepId);
    const iconEl = $(iconId);
    const descEl = $(descId);
    if (!stepEl || !iconEl || !descEl) return;
    stepEl.classList.remove("is-active", "is-done", "is-err");
    if (status === "active") {
      stepEl.classList.add("is-active");
      iconEl.textContent = "⏳";
    } else if (status === "done") {
      stepEl.classList.add("is-done");
      iconEl.textContent = "✓";
    } else if (status === "err") {
      stepEl.classList.add("is-err");
      iconEl.textContent = "✕";
    } else {
      iconEl.textContent = "○";
    }
    if (descText != null) descEl.textContent = descText;
  }

  function openUpdateProgressModal({ source = "manual", beforeCommit = null, targetCommit = null } = {}) {
    $("settingsModal").classList.add("hidden");
    $("updateProgressModal").classList.remove("hidden");
    $("updateModalFooter").classList.add("hidden");
    $("updateModalTitle").textContent =
      source === "auto" ? "🔄 Auto-Update wird installiert…" : "🔄 Software-Update läuft…";
    $("updateModalBadge").className = "badge badge-warn";
    $("updateModalBadge").textContent = "Läuft…";
    $("updateModalProgressBar").style.width = "28%";
    $("updateModalDetail").textContent = "";

    const targetInfo =
      beforeCommit && targetCommit
        ? `Aktualisiere ${beforeCommit} → ${targetCommit}…`
        : targetCommit
        ? `Installiere Version ${targetCommit}…`
        : "Lade neueste Version von GitHub…";
    setUpdateStepState("updStepDownload", "updIconDownload", "updDescDownload", "active", targetInfo);
    setUpdateStepState("updStepRestart", "updIconRestart", "updDescRestart", "pending", "Wartet auf Installation…");
    setUpdateStepState("updStepReady", "updIconReady", "updDescReady", "pending", "Wartet auf neuen Server-Start…");
  }

  function renderUpdateStatus(data) {
    if (!data) return;
    state.lastUpdateStatus = data;
    checkPostUpdateCompletion(data);

    const headerBtn = $("headerUpdateBtn");
    const verPill = $("versionStatusPill");
    const verDot = $("versionStatusDot");
    const verText = $("versionStatusText");
    const applyBtn = $("btnApplyUpdate");
    const verEl = $("updateVersionInfo");
    const detailEl = $("updateStatusDetail");
    const autoMetaEl = $("autoUpdateMeta");
    const lastBoxEl = $("lastInstalledUpdateBox");

    if (data.local_commit) {
      verEl.textContent = `Installierte Version: ${data.local_commit} (${data.branch || "main"}) — ${data.local_message || ""}`;
    } else {
      verEl.textContent = "Keine Git-Version erkannt";
    }

    const au = data.auto_update;
    if (au && autoMetaEl) {
      const parts = [];
      if (au.enabled) {
        parts.push(`Auto-Update aktiv (alle ${au.interval_minutes} Min.)`);
      } else {
        parts.push("Auto-Update deaktiviert");
      }
      const checkedStr = formatCheckTimestamp(au.last_checked_at);
      if (checkedStr) parts.push(`Geprüft: ${checkedStr} Uhr`);
      if (au.pending_idle_update) {
        parts.push("⏳ Wartet auf Abschluss laufender Kodierungen");
      } else if (au.note && au.note !== "Aktuell" && au.note !== "Auto-Update deaktiviert") {
        parts.push(au.note);
      }
      autoMetaEl.textContent = parts.join(" · ");
    }

    // Persistent last-completed update history card
    const lastUpd = data.last_installed_update;
    if (lastBoxEl) {
      if (lastUpd && lastUpd.after_commit) {
        lastBoxEl.classList.remove("hidden");
        const whenStr = formatDateTime(lastUpd.completed_at) || "kürzlich";
        const modeStr = lastUpd.source === "auto" ? "Auto-Update" : "Manuell";
        const msgStr = lastUpd.after_message ? ` — „${lastUpd.after_message}“` : "";
        lastBoxEl.innerHTML = `<strong>✓ Letztes Update fertig:</strong> ${escapeHtml(whenStr)} (${escapeHtml(modeStr)}) · <code>${escapeHtml(lastUpd.before_commit || "?")}</code> → <code>${escapeHtml(lastUpd.after_commit)}</code>${escapeHtml(msgStr)}`;
      } else {
        lastBoxEl.classList.add("hidden");
      }
    }

    if (data.update_available) {
      if (au?.pending_idle_update) {
        headerBtn.classList.add("hidden");
        verPill.classList.remove("hidden");
        verDot.className = "dot dot-warn";
        verText.textContent = `⏳ Auto-Update wartet (${data.commits_behind})`;
      } else {
        verPill.classList.add("hidden");
        headerBtn.classList.remove("hidden");
        headerBtn.textContent = `⬆ Update verfügbar (${data.commits_behind})`;
      }
      if (data.can_self_update) {
        applyBtn.classList.remove("hidden");
      }
      const commitsHtml = (data.incoming_commits || [])
        .map((c) => `<li>${escapeHtml(c)}</li>`)
        .join("");
      const waitingBadge = au?.pending_idle_update
        ? ` <span class="badge badge-warn">⏳ Installiert automatisch sobald Kodierung fertig ist</span>`
        : "";
      detailEl.innerHTML = `
        <span class="badge badge-ok">⬆ ${data.commits_behind} neue(r) Commit(s) bereit (Ziel: ${escapeHtml(data.remote_commit || "")})</span>${waitingBadge}
        ${commitsHtml ? `<ul class="update-commits-list">${commitsHtml}</ul>` : ""}
      `;
    } else {
      headerBtn.classList.add("hidden");
      applyBtn.classList.add("hidden");
      if (data.local_commit) {
        verPill.classList.remove("hidden");
        verDot.className = data.error ? "dot dot-warn" : "dot dot-ok";
        verText.textContent = `✓ Aktuell (${data.local_commit})`;
      }
      if (data.error) {
        detailEl.innerHTML = `<span class="badge badge-warn">${escapeHtml(data.error)}</span>`;
      } else {
        detailEl.innerHTML = `<span class="badge badge-ok">✓ Fertig &amp; auf dem neuesten Stand (${escapeHtml(data.local_commit || "aktuell")})</span>`;
      }
    }
  }

  async function waitForServerAndReload({
    oldBootId = null,
    beforeCommit = null,
    targetCommit = null,
    afterMessage = "",
    source = "manual",
  } = {}) {
    if (state.updateInProgress) return;
    state.updateInProgress = true;

    const verTransition =
      beforeCommit && targetCommit ? `${beforeCommit} → ${targetCommit}` : targetCommit || "neue Version";
    setUpdateStepState(
      "updStepDownload",
      "updIconDownload",
      "updDescDownload",
      "done",
      `Dateien installiert (${verTransition})`
    );
    setUpdateStepState(
      "updStepRestart",
      "updIconRestart",
      "updDescRestart",
      "active",
      "WebBrake-Dienst wird neu gestartet…"
    );
    $("updateModalProgressBar").style.width = "65%";

    const startedAt = Date.now();
    let sawDisconnectOrNewBoot = false;

    for (let attempt = 0; attempt < 40; attempt++) {
      // Wait 1.6s initially so _schedule_restart(1.2s) triggers before first poll
      await new Promise((r) => setTimeout(r, attempt === 0 ? 1600 : 1000));
      const elapsedSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
      setUpdateStepState(
        "updStepRestart",
        "updIconRestart",
        "updDescRestart",
        "active",
        `Warte auf neuen Server-Prozess… (${elapsedSec}s)`
      );

      try {
        const res = await fetch("/api/update/status?fetch=false", { cache: "no-store" });
        if (!res.ok) {
          sawDisconnectOrNewBoot = true;
          continue;
        }
        const st = await res.json();
        const bootChanged = Boolean(oldBootId && st.boot_id && st.boot_id !== oldBootId);
        const commitReached = Boolean(targetCommit && st.local_commit === targetCommit && (bootChanged || sawDisconnectOrNewBoot || attempt >= 2));

        if (bootChanged || commitReached || (!oldBootId && !targetCommit && attempt >= 2)) {
          setUpdateStepState(
            "updStepRestart",
            "updIconRestart",
            "updDescRestart",
            "done",
            `Server erfolgreich neu gestartet (${elapsedSec}s)`
          );
          setUpdateStepState(
            "updStepReady",
            "updIconReady",
            "updDescReady",
            "done",
            `Fertig! Version ${st.local_commit || targetCommit || ""} ist jetzt aktiv.`
          );
          $("updateModalProgressBar").style.width = "100%";
          $("updateModalTitle").textContent = "✓ Update fertig!";
          $("updateModalBadge").className = "badge badge-ok";
          $("updateModalBadge").textContent = "✓ Abgeschlossen";
          $("updateModalDetail").textContent = "Oberfläche wird jetzt aktualisiert…";

          try {
            sessionStorage.setItem(
              "webbrake_just_updated",
              JSON.stringify({
                before_commit: beforeCommit,
                after_commit: st.local_commit || targetCommit,
                after_message: st.local_message || afterMessage,
                source,
              })
            );
          } catch (_) {}

          await new Promise((r) => setTimeout(r, 1050));
          window.location.reload();
          return;
        }
      } catch (_) {
        sawDisconnectOrNewBoot = true;
      }
    }

    state.updateInProgress = false;
    setUpdateStepState(
      "updStepRestart",
      "updIconRestart",
      "updDescRestart",
      "err",
      "Server hat nach 40 Sekunden noch nicht geantwortet."
    );
    $("updateModalTitle").textContent = "⚠ Neustart dauert länger als erwartet";
    $("updateModalBadge").className = "badge badge-warn";
    $("updateModalBadge").textContent = "Manuell prüfen";
    $("updateModalDetail").textContent =
      "Das Update wurde heruntergeladen, aber der Dienst antwortet noch nicht. Klicke auf „Seite jetzt neu laden“.";
    $("updateModalFooter").classList.remove("hidden");
  }

  async function triggerUpdate(force = false) {
    const applyBtn = $("btnApplyUpdate");
    const oldBootId = state.lastUpdateStatus?.boot_id || null;
    const beforeCommit = state.lastUpdateStatus?.local_commit || null;
    const targetCommit = state.lastUpdateStatus?.remote_commit || null;

    applyBtn.disabled = true;
    applyBtn.textContent = "⏳ Aktualisiere...";
    openUpdateProgressModal({
      source: "manual",
      beforeCommit,
      targetCommit,
    });
    try {
      const res = await fetch("/api/update/apply", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ force }),
      });
      if (res.status === 409) {
        $("updateProgressModal").classList.add("hidden");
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
      if (data.restarting) {
        await waitForServerAndReload({
          oldBootId: data.boot_id || oldBootId,
          beforeCommit: data.before_commit || beforeCommit,
          targetCommit: data.after_commit || targetCommit,
          afterMessage: data.after_message || "",
          source: "manual",
        });
      } else {
        $("updateProgressModal").classList.add("hidden");
        showToast(data.message, "ok");
        await checkUpdate(false, false);
      }
    } catch (err) {
      $("updateProgressModal").classList.add("hidden");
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
    $("cfgAutoUpdateEnabled").checked = s.auto_update_enabled !== false;
    const intervalStr = String(s.auto_update_interval_minutes || 15);
    const intervalSelect = $("cfgAutoUpdateInterval");
    if (!Array.from(intervalSelect.options).some((o) => o.value === intervalStr)) {
      const customOpt = document.createElement("option");
      customOpt.value = intervalStr;
      customOpt.textContent = `Alle ${intervalStr} Min.`;
      intervalSelect.appendChild(customOpt);
    }
    intervalSelect.value = intervalStr;
    intervalSelect.disabled = !$("cfgAutoUpdateEnabled").checked;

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

  async function saveAutoUpdatePrefsLive() {
    const enabled = $("cfgAutoUpdateEnabled").checked;
    const interval = Number($("cfgAutoUpdateInterval").value) || 15;
    $("cfgAutoUpdateInterval").disabled = !enabled;
    try {
      await api("/api/settings", {
        method: "PUT",
        body: JSON.stringify({
          auto_update_enabled: enabled,
          auto_update_interval_minutes: interval,
        }),
      });
      await checkUpdate(false, false);
      showToast(
        enabled ? `Auto-Update aktiviert (alle ${interval} Min.)` : "Auto-Update deaktiviert",
        "ok"
      );
    } catch (err) {
      showToast(`Auto-Update-Einstellung fehlgeschlagen: ${err.message}`, "err");
    }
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
          auto_update_enabled: $("cfgAutoUpdateEnabled").checked,
          auto_update_interval_minutes: Number($("cfgAutoUpdateInterval").value) || 15,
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
        const unprobed = [];
        for (const f of res.files || []) {
          state.selectedFiles.set(f.path, { name: f.name, size: f.size || 0 });
          if (!first) first = f.path;
          if (!state.probeCache.has(f.path) && unprobed.length < 50) {
            unprobed.push(f.path);
          }
        }
        if (!state.activeVideoPath && first) setActiveReferenceVideo(first);
        updateSelectionUI();
        renderFileTable();
        if (unprobed.length > 0) batchProbeVideos(unprobed);
        showToast(`${res.count} Video(s) aus Ordner & Unterordnern ausgewählt`, "ok");
      } catch (err) {
        showToast(err.message, "err");
      }
    });

    $("activeVideoSelect").addEventListener("change", (e) => {
      setActiveReferenceVideo(e.target.value);
    });

    $("btnLoadAudioTracks").addEventListener("click", loadSourceAudioTracks);
    $("btnAudioKeepAll").addEventListener("click", () => setAudioQuickFilter("all"));
    $("btnAudioOnlyDe").addEventListener("click", () => setAudioQuickFilter("de"));
    $("btnAudioOnlyDeEn").addEventListener("click", () => setAudioQuickFilter("deen"));
    $("btnAudioDropAll").addEventListener("click", () => setAudioQuickFilter("none"));

    $("btnSubKeepAll").addEventListener("click", () => setSubQuickFilter("all"));
    $("btnSubOnlyDe").addEventListener("click", () => setSubQuickFilter("de"));
    $("btnSubOnlyDeEn").addEventListener("click", () => setSubQuickFilter("deen"));
    $("btnSubDropAll").addEventListener("click", () => setSubQuickFilter("none"));

    // 7 HandBrake Tabs
    document.querySelectorAll(".tab").forEach((tabBtn) => {
      tabBtn.addEventListener("click", () => switchTab(tabBtn.dataset.tab));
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
      if (e.target.closest(".track-pick-row")) return;
      if (e.target.id === "optAudioMode" && e.target.value !== "none") {
        state.audioFilter.lastNonNoneMode = e.target.value;
        const m = state.activeVideoPath ? state.probeCache.get(state.activeVideoPath) : null;
        if (m?.audio_tracks?.length && state.audioFilter.excludeTracks.size >= m.audio_tracks.length) {
          state.audioFilter.excludeTracks.clear();
        }
      }
      if (e.target.id === "optSubtitleMode" && e.target.value === "all") {
        const m = state.activeVideoPath ? state.probeCache.get(state.activeVideoPath) : null;
        if (m?.subtitle_tracks?.length && state.subFilter.excludeTracks.size >= m.subtitle_tracks.length) {
          state.subFilter.excludeTracks.clear();
        }
      }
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
    $("versionStatusPill").addEventListener("click", openSettingsModal);
    $("dismissUpdateBannerBtn").addEventListener("click", () => $("updateDoneBanner").classList.add("hidden"));
    $("closeUpdateModalBtn").addEventListener("click", () => $("updateProgressModal").classList.add("hidden"));
    $("btnReloadAfterUpdate").addEventListener("click", () => window.location.reload());
    $("btnCheckUpdate").addEventListener("click", () => checkUpdate(true, true));
    $("btnApplyUpdate").addEventListener("click", () => triggerUpdate(false));
    $("cfgAutoUpdateEnabled").addEventListener("change", saveAutoUpdatePrefsLive);
    $("cfgAutoUpdateInterval").addEventListener("change", saveAutoUpdatePrefsLive);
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
