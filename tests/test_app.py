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
    parse_ffmpeg_progress_block,
    parse_handbrake_progress,
    resolve_engine,
)
from app.main import app, queue_manager
from app.media import find_ffmpeg, resolve_safe_path
from app.models import AudioTrackConfig, EncodeOptions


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

    def test_parse_ffmpeg_progress(self) -> None:
        block = {"out_time_us": "5000000", "fps": "30.0", "speed": "2.0x"}
        parsed = parse_ffmpeg_progress_block(block, duration_sec=10.0)
        self.assertIsNotNone(parsed)
        assert parsed is not None
        self.assertEqual(parsed["percent"], 50.0)
        self.assertEqual(parsed["fps"], 30.0)
        self.assertEqual(parsed["eta"], "00h00m02s")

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
        config.media_root = self._tmpdir.resolve()
        config.output_root = (self._tmpdir / "out").resolve()
        self.client = TestClient(app)

    def tearDown(self) -> None:
        config.media_root = self._orig_media_root
        config.output_root = self._orig_output_root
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
        self.assertIn("update_available", data)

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

        queue_manager.delete_job(job_id)


if __name__ == "__main__":
    unittest.main()
