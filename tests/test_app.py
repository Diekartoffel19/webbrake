"""Unit and end-to-end integration tests for WebBrake (Full HandBrake GUI parity)."""

from __future__ import annotations

import shutil
import subprocess
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from app.config import config
from app.handbrake import (
    QUICK_PROFILES,
    build_ffmpeg_command,
    build_handbrake_command,
    compute_live_estimated_size,
    estimate_final_size_bytes,
    normalize_lang,
    parse_ffmpeg_progress_block,
    parse_handbrake_progress,
    resolve_audio_track_selection,
    resolve_engine,
    resolve_subtitle_track_selection,
)
from app.main import app, queue_manager
from app.media import find_ffmpeg, resolve_safe_path
from app.models import AudioTrackConfig, EncodeOptions
from app.updater import AutoUpdateManager, _save_last_installed_update, get_last_installed_update


class TestHandBrakeAndParsers(unittest.TestCase):
    def test_parse_handbrake_progress_full(self) -> None:
        line = "Encoding: task 1 of 1, 42.35 % (64.12 fps, avg 58.90 fps, ETA 00h01m23s)"
        parsed = parse_handbrake_progress(line)
        self.assertIsNotNone(parsed)
        assert parsed is not None
        self.assertEqual(parsed["percent"], 42.35)
        self.assertEqual(parsed["fps"], 64.1)
        self.assertEqual(parsed["avg_fps"], 58.9)
        self.assertEqual(parsed["eta"], "00h01m23s")

    def test_parse_handbrake_progress_minimal(self) -> None:
        line = "Encoding: task 1 of 2, 0.50 %"
        parsed = parse_handbrake_progress(line)
        self.assertIsNotNone(parsed)
        assert parsed is not None
        self.assertEqual(parsed["percent"], 0.5)
        self.assertEqual(parsed["task"], "1 of 2")
        self.assertFalse(parsed["is_final_pass"])

        line_pass2 = "Encoding: task 2 of 2, 50.00 %"
        parsed2 = parse_handbrake_progress(line_pass2)
        assert parsed2 is not None
        self.assertTrue(parsed2["is_final_pass"])

    def test_parse_ffmpeg_progress(self) -> None:
        block = {"out_time_us": "5000000", "fps": "30.0", "speed": "2.0x", "total_size": "1048576"}
        parsed = parse_ffmpeg_progress_block(block, duration_sec=10.0)
        self.assertIsNotNone(parsed)
        assert parsed is not None
        self.assertEqual(parsed["percent"], 50.0)
        self.assertEqual(parsed["fps"], 30.0)
        self.assertEqual(parsed["eta"], "00h00m02s")
        self.assertEqual(parsed["total_size"], 1048576)

    def test_track_deletion_and_language_filtering(self) -> None:
        self.assertEqual(normalize_lang("ger"), "deu")
        self.assertEqual(normalize_lang("de-DE"), "deu")
        self.assertEqual(normalize_lang("fre"), "fra")

        probe_meta = {
            "duration": 3600.0,
            "width": 1920,
            "height": 1080,
            "fps": 24.0,
            "video_codec": "h264",
            "audio_tracks": [
                {"codec": "eac3", "channels": 6, "language": "ger", "title": "Deutsch"},
                {"codec": "ac3", "channels": 6, "language": "fre", "title": "Francais"},
                {"codec": "dts", "channels": 6, "language": "eng", "title": "English"},
                {"codec": "aac", "channels": 2, "language": "deu", "title": "Regiekommentar"},
            ],
            "subtitle_tracks": [
                {"codec": "subrip", "language": "ger", "forced": True},
                {"codec": "subrip", "language": "deu", "forced": False},
                {"codec": "subrip", "language": "fre", "forced": False},
                {"codec": "hdmv_pgs_subtitle", "language": "spa", "forced": False},
                {"codec": "subrip", "language": "eng", "forced": False},
            ],
        }

        # Delete French (#2) via language filter + delete German commentary (#4) via track exclusion
        opts = EncodeOptions(
            container="mkv",
            audio_mode="copy",
            all_audio_tracks=True,
            audio_keep_langs=["de", "en"],
            audio_exclude_tracks="4",
            subtitle_mode="all",
            subtitle_exclude_langs=["fra", "spa"],
            subtitle_exclude_tracks="2",
        )
        self.assertEqual(resolve_audio_track_selection(opts, probe_meta), [1, 3])
        self.assertEqual(resolve_subtitle_track_selection(opts, probe_meta), [1, 5])

        hb_cmd = build_handbrake_command(
            Path("/media/movie.mkv"),
            Path("/media/out.mkv"),
            opts,
            "HandBrakeCLI",
            validate_external_files=False,
            probe_meta=probe_meta,
        )
        self.assertEqual(hb_cmd[hb_cmd.index("-a") + 1], "1,3")
        self.assertEqual(hb_cmd[hb_cmd.index("-E") + 1], "copy,copy")
        self.assertEqual(hb_cmd[hb_cmd.index("--subtitle") + 1], "1,5")

        ff_cmd = build_ffmpeg_command(
            Path("/media/movie.mkv"),
            Path("/media/out.mkv"),
            opts,
            "ffmpeg",
            validate_external_files=False,
            probe_meta=probe_meta,
        )
        self.assertIn("0:a:0?", ff_cmd)
        self.assertIn("0:a:2?", ff_cmd)
        self.assertNotIn("0:a:1?", ff_cmd)
        self.assertNotIn("0:a:3?", ff_cmd)
        self.assertIn("0:s:0?", ff_cmd)
        self.assertIn("0:s:4?", ff_cmd)
        self.assertNotIn("0:s:2?", ff_cmd)

        # Delete all audio & all subtitles
        mute_opts = EncodeOptions(container="mkv", audio_mode="none", subtitle_mode="none")
        hb_mute = build_handbrake_command(
            Path("/media/movie.mkv"),
            Path("/media/out.mkv"),
            mute_opts,
            "HandBrakeCLI",
            validate_external_files=False,
            probe_meta=probe_meta,
        )
        self.assertEqual(hb_mute[hb_mute.index("-a") + 1], "none")
        self.assertEqual(hb_mute[hb_mute.index("--subtitle") + 1], "none")

        ff_mute = build_ffmpeg_command(
            Path("/media/movie.mkv"),
            Path("/media/out.mkv"),
            mute_opts,
            "ffmpeg",
            validate_external_files=False,
            probe_meta=probe_meta,
        )
        self.assertIn("-an", ff_mute)
        self.assertIn("-sn", ff_mute)
        self.assertNotIn("-c:a", ff_mute)

        # Fallback to first track if batch language filter matches nothing on an untagged file
        untagged_meta = {"audio_tracks": [{"codec": "aac", "channels": 2, "language": "und"}]}
        lang_only_opts = EncodeOptions(all_audio_tracks=True, audio_keep_langs=["deu"])
        self.assertEqual(resolve_audio_track_selection(lang_only_opts, untagged_meta), [1])

    def test_size_estimation_and_live_projection(self) -> None:
        probe_meta = {
            "duration": 7200.0,
            "width": 1920,
            "height": 1080,
            "fps": 24.0,
            "video_codec": "h264",
            "audio_tracks": [
                {"codec": "truehd", "channels": 8, "size_bytes": 3_000_000_000, "language": "deu"},
                {"codec": "truehd", "channels": 8, "size_bytes": 3_000_000_000, "language": "fra"},
            ],
            "subtitle_tracks": [],
        }
        input_size = 20_000_000_000  # 20 GB

        keep_all = EncodeOptions(container="mkv", video_encoder="x265", rf=23, audio_mode="copy", all_audio_tracks=True)
        drop_fra = EncodeOptions(
            container="mkv",
            video_encoder="x265",
            rf=23,
            audio_mode="copy",
            all_audio_tracks=True,
            audio_exclude_langs=["fra"],
        )
        higher_rf = EncodeOptions(
            container="mkv",
            video_encoder="x265",
            rf=28,
            audio_mode="copy",
            all_audio_tracks=True,
            audio_exclude_langs=["fra"],
        )

        est_all = estimate_final_size_bytes(input_size, keep_all, probe_meta)
        est_no_fra = estimate_final_size_bytes(input_size, drop_fra, probe_meta)
        est_rf28 = estimate_final_size_bytes(input_size, higher_rf, probe_meta)
        assert est_all is not None and est_no_fra is not None and est_rf28 is not None
        # Dropping 3 GB TrueHD French track must reduce estimated size by ~3 GB
        self.assertGreater(est_all - est_no_fra, 2_500_000_000)
        self.assertLess(est_rf28, est_no_fra)

        # Live size projection during encoding
        # Pass 1 of 2 (0 bytes written) keeps pre-estimate
        self.assertEqual(
            compute_live_estimated_size(0, 50.0, pre_estimate=5_000_000_000, is_final_pass=False),
            5_000_000_000,
        )
        # At 50% with 700 MB written -> ~1.4 GB final size
        live_50 = compute_live_estimated_size(700_000_000, 50.0, pre_estimate=1_500_000_000)
        assert live_50 is not None
        self.assertAlmostEqual(live_50, 1_400_000_000, delta=50_000_000)
        # Never smaller than bytes already written
        live_99 = compute_live_estimated_size(1_390_000_000, 99.0, prev_estimate=1_400_000_000)
        assert live_99 is not None
        self.assertGreaterEqual(live_99, 1_390_000_000)

    def test_build_handbrake_command_full_gui_tabs(self) -> None:
        opts = EncodeOptions(
            # Summary & Range
            container="mkv",
            align_av=True,
            range_mode="chapters",
            range_start="2",
            range_end="6",
            title_number=1,
            # Dimensions
            max_resolution="custom",
            custom_width=1280,
            custom_height=720,
            allow_upscaling=True,
            anamorphic="loose",
            crop_mode="custom",
            crop_top=10,
            crop_bottom=10,
            crop_left=0,
            crop_right=0,
            rotation=90,
            hflip=True,
            pad_mode="custom",
            pad_top=4,
            pad_bottom=4,
            # Filters
            detelecine="default",
            comb_detect="default",
            deinterlace="yadif",
            deinterlace_preset="bob",
            denoise="nlmeans",
            denoise_preset="medium",
            denoise_tune="film",
            chroma_smooth="light",
            sharpen="unsharp",
            sharpen_preset="strong",
            deblock="light",
            colorspace="bt709",
            grayscale=True,
            # Video
            video_encoder="x265_10bit",
            quality_mode="bitrate",
            video_bitrate_kbps=3200,
            two_pass=True,
            turbo_first_pass=True,
            encoder_preset="slow",
            encoder_tune="grain",
            encoder_profile="main10",
            encoder_level="4.1",
            extra_encoder_opts="aq-mode=3:bframes=6",
            framerate="23.976",
            framerate_mode="cfr",
            # Audio Multi-Track
            audio_tracks=[
                AudioTrackConfig(
                    source_track="1",
                    codec="av_aac",
                    bitrate=192,
                    mixdown="stereo",
                    samplerate="48",
                    gain=2.0,
                    drc=1.5,
                    name="Deutsch",
                ),
                AudioTrackConfig(
                    source_track="2",
                    codec="copy:ac3",
                    name="English AC3",
                ),
            ],
            # Subtitles
            subtitle_mode="custom",
            subtitle_tracks="1,2",
            subtitle_burned=True,
            subtitle_burn_track=1,
            subtitle_forced=True,
            external_srt_path="sub.srt",
            external_srt_lang="deu",
            # Chapters
            include_chapters=False,
        )
        cmd = build_handbrake_command(
            Path("/media/in.mkv"),
            Path("/media/out.mkv"),
            opts,
            "HandBrakeCLI",
            validate_external_files=False,
        )

        # Summary & Range
        self.assertIn("-t", cmd)
        self.assertIn("-c", cmd)
        self.assertIn("2-6", cmd)
        self.assertIn("--align-av", cmd)
        # Dimensions
        self.assertIn("--maxWidth", cmd)
        self.assertIn("1280", cmd)
        self.assertIn("--allow-upscaling", cmd)
        self.assertIn("--loose-anamorphic", cmd)
        self.assertIn("10:10:0:0", cmd)
        self.assertIn("--rotate=angle=90:hflip=1", cmd)
        self.assertIn("--pad", cmd)
        # Filters
        self.assertIn("--detelecine", cmd)
        self.assertIn("--comb-detect", cmd)
        self.assertIn("--deinterlace=bob", cmd)
        self.assertIn("--nlmeans=medium", cmd)
        self.assertIn("--nlmeans-tune=film", cmd)
        self.assertIn("--chroma-smooth=light", cmd)
        self.assertIn("--unsharp=strong", cmd)
        self.assertIn("--deblock=light", cmd)
        self.assertIn("--colorspace=bt709", cmd)
        self.assertIn("--grayscale", cmd)
        # Video
        self.assertIn("x265_10bit", cmd)
        self.assertIn("--two-pass", cmd)
        self.assertIn("--turbo", cmd)
        self.assertIn("--encoder-tune", cmd)
        self.assertIn("--encoder-profile", cmd)
        self.assertIn("--encoder-level", cmd)
        self.assertIn("-x", cmd)
        self.assertIn("23.976", cmd)
        self.assertIn("--cfr", cmd)
        # Multi-track Audio
        self.assertIn("1,2", cmd)
        self.assertIn("av_aac,copy:ac3", cmd)
        self.assertIn("192,auto", cmd)
        self.assertIn("--gain", cmd)
        self.assertIn("-D", cmd)
        self.assertIn("--aname", cmd)
        # Subtitles & Chapters
        self.assertIn("--subtitle-burned=1", cmd)
        self.assertIn("--subtitle-forced", cmd)
        self.assertIn("--srt-file", cmd)
        self.assertIn("--no-markers", cmd)

    def test_build_handbrake_command_native_preset(self) -> None:
        opts = EncodeOptions(
            use_handbrake_preset=True,
            handbrake_preset="Fast 1080p30",
            container="mp4",
            web_optimized=True,
        )
        cmd = build_handbrake_command(Path("/media/a.mov"), Path("/media/a.mp4"), opts, "HandBrakeCLI")
        self.assertIn("-Z", cmd)
        self.assertIn("Fast 1080p30", cmd)
        self.assertIn("--optimize", cmd)

    def test_build_ffmpeg_command_svt_av1_preset_mapping(self) -> None:
        opts = EncodeOptions(
            container="mkv",
            video_encoder="svt_av1",
            rf=30,
            encoder_preset="fast",
            audio_mode="opus_128",
        )
        cmd = build_ffmpeg_command(Path("/media/in.mp4"), Path("/media/out.mkv"), opts, "ffmpeg")
        self.assertIn("libsvtav1", cmd)
        idx = cmd.index("-preset")
        self.assertEqual(cmd[idx + 1], "7")
        # Jellyfin metadata + MKV attachments preserved by default
        self.assertIn("-map_metadata", cmd)
        self.assertIn("0:t?", cmd)

    def test_jellyfin_default_profile_preserves_all_tracks_and_metadata(self) -> None:
        default_profile = QUICK_PROFILES[0]
        self.assertEqual(default_profile["id"], "jellyfin_optimal_h265")
        opts = EncodeOptions(**default_profile["options"])
        self.assertEqual(opts.container, "mkv")
        self.assertTrue(opts.all_audio_tracks)
        self.assertEqual(opts.subtitle_mode, "all")
        self.assertTrue(opts.include_chapters)
        self.assertTrue(opts.keep_metadata)
        self.assertTrue(opts.preserve_timestamps)

        hb_cmd = build_handbrake_command(Path("/media/movie.mkv"), Path("/media/out.mkv"), opts, "HandBrakeCLI")
        self.assertIn("--all-audio", hb_cmd)
        self.assertIn("--all-subtitles", hb_cmd)
        self.assertIn("--markers", hb_cmd)
        self.assertNotIn("--no-metadata", hb_cmd)

        stripped_opts = EncodeOptions(keep_metadata=False)
        hb_stripped = build_handbrake_command(Path("/media/a.mkv"), Path("/media/b.mkv"), stripped_opts, "HandBrakeCLI")
        self.assertIn("--no-metadata", hb_stripped)

    def test_intel_qsv_and_vaapi_ffmpeg_and_auto_routing(self) -> None:
        vaapi_opts = EncodeOptions(container="mkv", video_encoder="vaapi_h265", rf=23.5)
        vaapi_cmd = build_ffmpeg_command(
            Path("/media/in.mkv"), Path("/media/out.mkv"), vaapi_opts, "ffmpeg", validate_external_files=False
        )
        self.assertIn("-init_hw_device", vaapi_cmd)
        self.assertIn("-filter_hw_device", vaapi_cmd)
        self.assertIn("va", vaapi_cmd)
        self.assertIn("hevc_vaapi", vaapi_cmd)
        self.assertIn("-rc_mode", vaapi_cmd)
        self.assertIn("CQP", vaapi_cmd)
        self.assertIn("-qp", vaapi_cmd)
        self.assertEqual(vaapi_cmd[vaapi_cmd.index("-qp") + 1], "24")
        self.assertIn("format=nv12,hwupload", vaapi_cmd[vaapi_cmd.index("-vf") + 1])

        qsv_opts = EncodeOptions(container="mkv", video_encoder="qsv_h265", rf=22.4, encoder_preset="fast")
        qsv_cmd = build_ffmpeg_command(
            Path("/media/in.mkv"), Path("/media/out.mkv"), qsv_opts, "ffmpeg", validate_external_files=False
        )
        self.assertIn("hevc_qsv", qsv_cmd)
        self.assertEqual(qsv_cmd[qsv_cmd.index("-global_quality") + 1], "22")

        # On Linux when MFX/QSV session fails (-9), qsv_h265 transparently falls back to hevc_vaapi
        with (
            patch("app.handbrake.platform.system", return_value="Linux"),
            patch("app.handbrake.is_qsv_runtime_working", return_value=False),
            patch("app.handbrake.probe_vaapi_encoder", return_value=(True, {"LIBVA_DRIVER_NAME": "i965"}, ["-low_power", "1"], "")),
        ):
            fallback_cmd = build_ffmpeg_command(Path("/media/in.mkv"), Path("/media/out.mkv"), qsv_opts, "ffmpeg")
            self.assertIn("-filter_hw_device", fallback_cmd)
            self.assertIn("hevc_vaapi", fallback_cmd)
            self.assertIn("-low_power", fallback_cmd)
            self.assertNotIn("qsv=qs@va", fallback_cmd)

        # When HandBrakeCLI lacks qsv_h265, auto mode must route to ffmpeg
        with (
            patch("app.handbrake.find_handbrake_cli", return_value="/usr/bin/HandBrakeCLI"),
            patch("app.handbrake.find_ffmpeg", return_value="/usr/bin/ffmpeg"),
            patch("app.handbrake.get_handbrake_supported_encoders", return_value={"x264", "x265"}),
            patch("app.handbrake.get_ffmpeg_supported_encoders", return_value={"hevc_qsv", "hevc_vaapi"}),
        ):
            self.assertEqual(resolve_engine("auto", encoder="qsv_h265"), "ffmpeg")
            self.assertEqual(resolve_engine("auto", encoder="x265"), "handbrake")


class TestPathSafetyAndAPI(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = Path(tempfile.mkdtemp(prefix="webbrake_test_"))
        self._orig_media_root = config.media_root
        self._orig_output_root = config.output_root
        self._orig_settings_path = config.settings_path
        self._orig_auto_update = config.auto_update_enabled
        self._orig_auto_interval = config.auto_update_interval_minutes
        self._orig_data_dir = config.data_dir
        config.media_root = self._tmpdir.resolve()
        config.output_root = (self._tmpdir / "out").resolve()
        config.data_dir = self._tmpdir.resolve()
        config.settings_path = (self._tmpdir / "settings.json").resolve()
        self.client = TestClient(app)

    def tearDown(self) -> None:
        config.media_root = self._orig_media_root
        config.output_root = self._orig_output_root
        config.data_dir = self._orig_data_dir
        config.settings_path = self._orig_settings_path
        config.auto_update_enabled = self._orig_auto_update
        config.auto_update_interval_minutes = self._orig_auto_interval
        shutil.rmtree(self._tmpdir, ignore_errors=True)

    def test_path_traversal_blocked(self) -> None:
        with self.assertRaises(PermissionError):
            resolve_safe_path("../../etc/passwd")

        resp = self.client.get("/api/files", params={"path": "../.."})
        self.assertEqual(resp.status_code, 403)

    def test_command_preview_endpoint(self) -> None:
        resp = self.client.post(
            "/api/command-preview",
            json={
                "sample_file": "clip.mkv",
                "options": {
                    "container": "mp4",
                    "video_encoder": "x265",
                    "max_resolution": "720p",
                    "framerate": "24",
                    "framerate_mode": "cfr",
                    "grayscale": True,
                },
            },
        )
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertIn("command", data)
        self.assertIn("clip_compressed.mp4", data["command"])

    def test_update_status_endpoint(self) -> None:
        resp = self.client.get("/api/update/status", params={"fetch": "false"})
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertTrue(data["is_git_repo"])
        self.assertIsNotNone(data["local_commit"])
        self.assertIsNotNone(data["boot_id"])
        self.assertIn("update_available", data)
        self.assertIn("auto_update", data)
        self.assertTrue(data["auto_update"]["enabled"])

        # Persist and expose last_installed_update record across restarts
        _save_last_installed_update(
            {
                "before_commit": "111aaaa",
                "after_commit": data["local_commit"],
                "after_message": "feat: test update",
                "source": "auto",
                "completed_at": time.time(),
            }
        )
        self.assertIsNotNone(get_last_installed_update())
        r_with_hist = self.client.get("/api/update/status", params={"fetch": "false"}).json()
        self.assertEqual(r_with_hist["last_installed_update"]["before_commit"], "111aaaa")
        self.assertEqual(r_with_hist["last_installed_update"]["source"], "auto")

        # Toggle auto-update settings via PUT /api/settings
        r_put = self.client.put(
            "/api/settings",
            json={"auto_update_enabled": False, "auto_update_interval_minutes": 30},
        )
        self.assertEqual(r_put.status_code, 200)
        self.assertFalse(r_put.json()["auto_update_enabled"])
        self.assertEqual(r_put.json()["auto_update_interval_minutes"], 30)

        r_status2 = self.client.get("/api/update/status", params={"fetch": "false"}).json()
        self.assertFalse(r_status2["auto_update"]["enabled"])
        self.assertEqual(r_status2["auto_update"]["interval_minutes"], 30)

    def test_auto_update_manager_defers_while_busy_and_applies_when_idle(self) -> None:
        busy = True
        released_count = 0
        events: list[tuple[str, dict]] = []

        def _try_acquire() -> bool:
            return not busy

        def _release() -> None:
            nonlocal released_count
            released_count += 1

        mgr = AutoUpdateManager(
            try_acquire_idle_fn=_try_acquire,
            release_idle_fn=_release,
            is_busy_fn=lambda: busy,
            broadcast_fn=lambda et, payload: events.append((et, payload)),
        )

        fake_update_avail = {
            "is_git_repo": True,
            "can_self_update": True,
            "branch": "main",
            "local_commit": "111aaaa",
            "remote_commit": "222bbbb",
            "commits_behind": 2,
            "update_available": True,
            "incoming_commits": ["222bbbb feat: new", "199cccc fix: bug"],
            "error": None,
        }
        fake_apply_result = {
            "updated": True,
            "before_commit": "111aaaa",
            "after_commit": "222bbbb",
            "changed_files": ["static/app.js"],
            "deps_updated": False,
            "restarting": True,
            "message": "Update installiert",
        }

        config.auto_update_enabled = True
        with (
            patch("app.updater.get_update_status", return_value=fake_update_avail),
            patch("app.updater.has_uncommitted_tracked_changes", return_value=False),
            patch("app.updater.apply_update", return_value=fake_apply_result) as mock_apply,
        ):
            # 1. While encoding is active, auto-update MUST defer and NOT call apply_update
            res_busy = mgr.run_check_cycle(fetch_remote=True, trigger_restart=False)
            self.assertEqual(res_busy["action"], "deferred_busy")
            self.assertTrue(mgr.pending_idle_update)
            mock_apply.assert_not_called()
            self.assertEqual(len(events), 1)
            self.assertEqual(events[0][1]["state"], "waiting_for_idle")

            # 2. If working tree has local uncommitted edits, skip safely
            with patch("app.updater.has_uncommitted_tracked_changes", return_value=True):
                res_dirty = mgr.run_check_cycle(fetch_remote=False, trigger_restart=False)
                self.assertEqual(res_dirty["action"], "dirty_worktree")
                mock_apply.assert_not_called()

            # 3. Once queue becomes idle, auto-update installs immediately
            busy = False
            res_idle = mgr.run_check_cycle(fetch_remote=False, trigger_restart=False)
            self.assertEqual(res_idle["action"], "updated")
            self.assertFalse(mgr.pending_idle_update)
            mock_apply.assert_called_once_with(trigger_restart=False, source="auto")
            self.assertEqual([e[1]["state"] for e in events[-2:]], ["downloading", "restarting"])

    def test_delete_files_and_folders_safely(self) -> None:
        # Block deleting MEDIA_ROOT itself or traversing outside
        r_root = self.client.post("/api/files/delete", json={"paths": [""], "recursive": True})
        self.assertEqual(r_root.status_code, 403)

        r_escape = self.client.post("/api/files/delete", json={"paths": ["../outside.mkv"]})
        self.assertEqual(r_escape.status_code, 403)

        # Create file and folder inside temp media_root
        f1 = self._tmpdir / "old_movie.mkv"
        f1.write_bytes(b"1234567890")
        folder = self._tmpdir / "Movie Folder (2020)"
        folder.mkdir()
        (folder / "movie.mkv").write_bytes(b"abcdef")
        (folder / "movie.nfo").write_text("<movie/>", encoding="utf-8")

        # Delete single file
        r_del_file = self.client.post("/api/files/delete", json={"paths": ["old_movie.mkv"]})
        self.assertEqual(r_del_file.status_code, 200)
        self.assertEqual(r_del_file.json()["deleted_count"], 1)
        self.assertEqual(r_del_file.json()["freed_bytes"], 10)
        self.assertFalse(f1.exists())

        # Delete folder recursively
        r_del_dir = self.client.post(
            "/api/files/delete",
            json={"paths": ["Movie Folder (2020)"], "recursive": True},
        )
        self.assertEqual(r_del_dir.status_code, 200)
        self.assertEqual(r_del_dir.json()["deleted_count"], 1)
        self.assertGreaterEqual(r_del_dir.json()["freed_bytes"], 14)
        self.assertFalse(folder.exists())

    def test_browse_and_end_to_end_compression(self) -> None:
        ffmpeg = find_ffmpeg()
        if not ffmpeg:
            self.skipTest("ffmpeg nicht lokal installiert")

        sample_dir = self._tmpdir / "movies"
        sample_dir.mkdir(parents=True, exist_ok=True)
        sample_video = sample_dir / "sample.mp4"

        proc = subprocess.run(
            [
                ffmpeg,
                "-y",
                "-f",
                "lavfi",
                "-i",
                "testsrc=duration=2:size=640x360:rate=24",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=2",
                "-c:v",
                "libx264",
                "-crf",
                "10",
                "-preset",
                "ultrafast",
                "-c:a",
                "aac",
                "-b:a",
                "192k",
                str(sample_video),
            ],
            capture_output=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr.decode("utf-8", errors="ignore"))

        # 1. Browse root and subfolder
        r_root = self.client.get("/api/files")
        self.assertEqual(r_root.status_code, 200)
        self.assertIn("movies", [i["name"] for i in r_root.json()["items"]])

        r_sub = self.client.get("/api/files", params={"path": "movies"})
        self.assertEqual(r_sub.status_code, 200)
        self.assertEqual(r_sub.json()["items"][0]["path"], "movies/sample.mp4")

        # 2. Probe metadata (single + batch) & thumbnail
        r_probe = self.client.get("/api/probe", params={"path": "movies/sample.mp4"})
        self.assertEqual(r_probe.status_code, 200)
        probe_data = r_probe.json()
        self.assertEqual(probe_data["width"], 640)
        self.assertEqual(probe_data["extension"], "mp4")
        self.assertIn("chapter_count", probe_data)

        r_batch = self.client.post("/api/probe/batch", json={"paths": ["movies/sample.mp4"]})
        self.assertEqual(r_batch.status_code, 200)
        self.assertIn("movies/sample.mp4", r_batch.json()["items"])

        r_thumb = self.client.get("/api/thumbnail", params={"path": "movies/sample.mp4"})
        self.assertEqual(r_thumb.status_code, 200)
        self.assertEqual(r_thumb.headers["content-type"], "image/jpeg")

        # 3. Queue compression with Dimensions + Filters + Video CFR + Multi-Track Audio
        r_job = self.client.post(
            "/api/jobs",
            json={
                "files": ["movies/sample.mp4"],
                "options": {
                    "engine": "auto",
                    "container": "mp4",
                    "video_encoder": "x264",
                    "rf": 30,
                    "encoder_preset": "ultrafast",
                    "max_resolution": "custom",
                    "custom_width": 480,
                    "custom_height": 270,
                    "crop_mode": "custom",
                    "crop_top": 10,
                    "crop_bottom": 10,
                    "grayscale": True,
                    "framerate": "24",
                    "framerate_mode": "cfr",
                    "audio_tracks": [
                        {
                            "source_track": "1",
                            "codec": "av_aac",
                            "bitrate": 96,
                            "mixdown": "mono",
                            "samplerate": "44.1",
                            "gain": 0,
                            "drc": 0,
                            "name": "Mono",
                        }
                    ],
                    "subtitle_mode": "none",
                    "output_mode": "alongside",
                    "filename_suffix": "_small",
                    "skip_if_larger": False,
                    "preserve_timestamps": True,
                },
            },
        )
        self.assertEqual(r_job.status_code, 201)
        job_id = r_job.json()["created"][0]["id"]

        deadline = time.time() + 30
        final_job = None
        while time.time() < deadline:
            r_status = self.client.get(f"/api/jobs/{job_id}")
            self.assertEqual(r_status.status_code, 200)
            final_job = r_status.json()
            if final_job["status"] in ("completed", "failed", "cancelled"):
                break
            time.sleep(0.25)

        self.assertIsNotNone(final_job)
        assert final_job is not None
        self.assertEqual(final_job["status"], "completed", msg=final_job.get("error"))
        out_path = Path(final_job["output_path"])
        self.assertTrue(out_path.exists())
        self.assertLess(final_job["output_size"], final_job["input_size"])

        # Verify output dimensions respected scaling
        r_out_probe = self.client.get("/api/probe", params={"path": "movies/sample_small.mp4"})
        self.assertEqual(r_out_probe.status_code, 200)
        self.assertLessEqual(r_out_probe.json()["width"], 480)
        self.assertEqual(final_job["current_output_size"], final_job["output_size"])
        self.assertEqual(final_job["estimated_output_size"], final_job["output_size"])

        queue_manager.delete_job(job_id)

        # 4. Multi-audio MKV: delete French audio track via language filter & verify live size fields
        multi_mkv = sample_dir / "multi_lang.mkv"
        proc_mkv = subprocess.run(
            [
                ffmpeg,
                "-y",
                "-f",
                "lavfi",
                "-i",
                "testsrc=duration=1.5:size=320x240:rate=24",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=1.5",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=660:duration=1.5",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=880:duration=1.5",
                "-map",
                "0:v:0",
                "-map",
                "1:a:0",
                "-map",
                "2:a:0",
                "-map",
                "3:a:0",
                "-metadata:s:a:0",
                "language=deu",
                "-metadata:s:a:1",
                "language=fra",
                "-metadata:s:a:2",
                "language=eng",
                "-c:v",
                "libx264",
                "-crf",
                "14",
                "-preset",
                "ultrafast",
                "-c:a",
                "aac",
                "-b:a",
                "128k",
                str(multi_mkv),
            ],
            capture_output=True,
            check=False,
        )
        self.assertEqual(proc_mkv.returncode, 0, msg=proc_mkv.stderr.decode("utf-8", errors="ignore"))

        r_preview = self.client.post(
            "/api/command-preview",
            json={
                "sample_file": "movies/multi_lang.mkv",
                "options": {
                    "engine": "ffmpeg",
                    "container": "mkv",
                    "video_encoder": "x264",
                    "rf": 28,
                    "audio_mode": "copy",
                    "all_audio_tracks": True,
                    "audio_exclude_langs": ["fra"],
                },
            },
        )
        self.assertEqual(r_preview.status_code, 200)
        prev_json = r_preview.json()
        self.assertIsNotNone(prev_json["estimated_output_size"])
        self.assertIn("0:a:0?", prev_json["command"])
        self.assertIn("0:a:2?", prev_json["command"])
        self.assertNotIn("0:a:1?", prev_json["command"])

        r_job2 = self.client.post(
            "/api/jobs",
            json={
                "files": ["movies/multi_lang.mkv"],
                "options": {
                    "engine": "ffmpeg",
                    "container": "mkv",
                    "video_encoder": "x264",
                    "rf": 28,
                    "encoder_preset": "ultrafast",
                    "audio_mode": "copy",
                    "all_audio_tracks": True,
                    "audio_exclude_langs": ["fra"],
                    "output_mode": "alongside",
                    "filename_suffix": "_nofra",
                    "skip_if_larger": False,
                },
            },
        )
        self.assertEqual(r_job2.status_code, 201)
        created_job2 = r_job2.json()["created"][0]
        self.assertIsNotNone(created_job2["estimated_output_size"])
        job2_id = created_job2["id"]

        deadline2 = time.time() + 30
        final_job2 = None
        while time.time() < deadline2:
            final_job2 = self.client.get(f"/api/jobs/{job2_id}").json()
            if final_job2["status"] in ("completed", "failed", "cancelled"):
                break
            time.sleep(0.2)

        assert final_job2 is not None
        self.assertEqual(final_job2["status"], "completed", msg=final_job2.get("error"))
        r_nofra_probe = self.client.get("/api/probe", params={"path": "movies/multi_lang_nofra.mkv"}).json()
        kept_langs = [t["language"] for t in r_nofra_probe["audio_tracks"]]
        self.assertEqual(kept_langs, ["deu", "eng"])
        queue_manager.delete_job(job2_id)


if __name__ == "__main__":
    unittest.main()
