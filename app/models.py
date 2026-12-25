"""Pydantic request and response models mirroring the full HandBrake GUI."""

from __future__ import annotations

from typing import Literal
from pydantic import BaseModel, Field


class AudioTrackConfig(BaseModel):
    """Single audio track encoding rule (like a row in HandBrake's Audio tab)."""

    source_track: str = "1"  # "1", "2", ...
    codec: Literal[
        "av_aac",
        "ac3",
        "eac3",
        "opus",
        "vorbis",
        "mp3",
        "flac16",
        "flac24",
        "copy",
        "copy:aac",
        "copy:ac3",
        "copy:eac3",
        "copy:dts",
        "copy:dtshd",
        "copy:truehd",
        "copy:mp3",
    ] = "av_aac"
    bitrate: int = Field(default=160, ge=32, le=1536)
    mixdown: Literal["auto", "mono", "stereo", "dpl2", "5point1", "6point1", "7point1"] = "stereo"
    samplerate: Literal["auto", "22.05", "24", "32", "44.1", "48"] = "auto"
    gain: float = Field(default=0.0, ge=-20.0, le=20.0)
    drc: float = Field(default=0.0, ge=0.0, le=4.0)
    name: str = ""


class EncodeOptions(BaseModel):
    """Complete compression settings mirroring all HandBrake GUI tabs."""

    engine: Literal["auto", "handbrake", "ffmpeg"] = "auto"
    use_handbrake_preset: bool = False
    handbrake_preset: str = "Fast 1080p30"

    # ---- Tab 1: Summary (Übersicht) ----
    container: Literal["mp4", "mkv", "webm"] = "mp4"
    web_optimized: bool = True
    align_av: bool = False
    ipod_atom: bool = False
    range_mode: Literal["all", "chapters", "seconds", "frames"] = "all"
    range_start: str = ""
    range_end: str = ""
    title_number: int = Field(default=0, ge=0, le=99)

    # ---- Tab 2: Dimensions (Abmessungen) ----
    max_resolution: Literal[
        "original",
        "4320p",
        "2160p",
        "1440p",
        "1080p",
        "720p",
        "576p",
        "480p",
        "custom",
    ] = "original"
    custom_width: int | None = Field(default=None, ge=64, le=7680)
    custom_height: int | None = Field(default=None, ge=64, le=4320)
    allow_upscaling: bool = False
    anamorphic: Literal["auto", "loose", "none", "custom"] = "auto"
    crop_mode: Literal["auto", "none", "custom"] = "auto"
    crop_top: int = Field(default=0, ge=0, le=2000)
    crop_bottom: int = Field(default=0, ge=0, le=2000)
    crop_left: int = Field(default=0, ge=0, le=2000)
    crop_right: int = Field(default=0, ge=0, le=2000)
    rotation: Literal[0, 90, 180, 270] = 0
    hflip: bool = False
    pad_mode: Literal["none", "custom"] = "none"
    pad_top: int = Field(default=0, ge=0, le=1000)
    pad_bottom: int = Field(default=0, ge=0, le=1000)
    pad_left: int = Field(default=0, ge=0, le=1000)
    pad_right: int = Field(default=0, ge=0, le=1000)

    # ---- Tab 3: Filters (Filter) ----
    detelecine: Literal["off", "default"] = "off"
    comb_detect: Literal["off", "default"] = "off"
    deinterlace: Literal["off", "yadif", "decomb", "bwdif"] = "off"
    deinterlace_preset: Literal["default", "bob", "skip-spatial", "eedi2", "eedi2bob"] = "default"
    denoise: Literal["off", "nlmeans", "hqdn3d"] = "off"
    denoise_preset: Literal["ultralight", "light", "medium", "strong"] = "light"
    denoise_tune: Literal["none", "film", "grain", "highmotion", "animation"] = "none"
    chroma_smooth: Literal["off", "ultralight", "light", "medium", "strong"] = "off"
    sharpen: Literal["off", "unsharp", "lapsharp"] = "off"
    sharpen_preset: Literal["ultralight", "light", "medium", "strong"] = "light"
    deblock: Literal["off", "ultralight", "light", "medium", "strong"] = "off"
    colorspace: Literal["off", "bt709", "bt601-6-525", "bt601-6-625", "bt2020"] = "off"
    grayscale: bool = False

    # ---- Tab 4: Video ----
    video_encoder: Literal[
        "x264",
        "x264_10bit",
        "x265",
        "x265_10bit",
        "x265_12bit",
        "svt_av1",
        "svt_av1_10bit",
        "VP9",
        "VP8",
        "mpeg4",
        "mpeg2",
        "nvenc_h264",
        "nvenc_h265",
        "nvenc_av1",
        "qsv_h264",
        "qsv_h265",
        "qsv_av1",
        "vaapi_h264",
        "vaapi_h265",
        "vaapi_av1",
    ] = "x265"
    quality_mode: Literal["rf", "bitrate"] = "rf"
    rf: float = Field(default=24.0, ge=0.0, le=51.0)
    video_bitrate_kbps: int = Field(default=2500, ge=100, le=150000)
    two_pass: bool = False
    turbo_first_pass: bool = True
    encoder_preset: Literal[
        "ultrafast",
        "superfast",
        "veryfast",
        "faster",
        "fast",
        "medium",
        "slow",
        "slower",
        "veryslow",
        "placebo",
    ] = "medium"
    encoder_tune: Literal[
        "none",
        "film",
        "animation",
        "grain",
        "stillimage",
        "fastdecode",
        "zerolatency",
        "psnr",
        "ssim",
    ] = "none"
    encoder_profile: Literal["auto", "baseline", "main", "high", "high10", "main10"] = "auto"
    encoder_level: Literal[
        "auto", "3.0", "3.1", "4.0", "4.1", "4.2", "5.0", "5.1", "5.2", "6.0", "6.2"
    ] = "auto"
    extra_encoder_opts: str = ""
    framerate: Literal[
        "same",
        "5",
        "10",
        "12",
        "15",
        "20",
        "23.976",
        "24",
        "25",
        "29.97",
        "30",
        "48",
        "50",
        "59.94",
        "60",
        "72",
        "75",
        "90",
        "100",
        "120",
    ] = "same"
    framerate_mode: Literal["pfr", "cfr", "vfr"] = "pfr"

    # ---- Tab 5: Audio ----
    # Legacy/quick audio selector (used when audio_tracks list is empty)
    audio_mode: Literal["aac_128", "aac_192", "opus_128", "ac3_384", "copy", "none"] = "aac_128"
    all_audio_tracks: bool = False
    audio_keep_tracks: str = ""  # Optional 1-based audio tracks to keep, e.g. "1,3"
    audio_exclude_tracks: str = ""  # Optional 1-based audio tracks to delete, e.g. "2,4"
    audio_keep_langs: list[str] = Field(default_factory=list)  # e.g. ["deu", "eng"]
    audio_exclude_langs: list[str] = Field(default_factory=list)  # e.g. ["fra", "spa"]
    audio_fallback_first: bool = True
    audio_mixdown: Literal["auto", "mono", "stereo", "dpl2", "5point1", "6point1", "7point1"] = "stereo"
    audio_samplerate: Literal["auto", "22.05", "24", "32", "44.1", "48"] = "auto"
    audio_gain: float = Field(default=0.0, ge=-20.0, le=20.0)
    audio_drc: float = Field(default=0.0, ge=0.0, le=4.0)
    # Full HandBrake multi-track audio table (overrides simple audio_mode when non-empty)
    audio_tracks: list[AudioTrackConfig] = Field(default_factory=list)

    # ---- Tab 6: Subtitles (Untertitel) ----
    subtitle_mode: Literal["all", "scan", "none", "custom"] = "all"
    subtitle_tracks: str = ""  # e.g. "1,2"
    subtitle_exclude_tracks: str = ""  # Optional 1-based subtitle tracks to delete, e.g. "3,5"
    subtitle_keep_langs: list[str] = Field(default_factory=list)  # e.g. ["deu", "eng"]
    subtitle_exclude_langs: list[str] = Field(default_factory=list)  # e.g. ["fra", "spa"]
    subtitle_forced: bool = False
    subtitle_burned: bool = False
    subtitle_burn_track: int | None = Field(default=None, ge=1, le=99)
    external_srt_path: str = ""
    external_srt_lang: str = "deu"

    # ---- Tab 7: Chapters, Metadata & Output (Kapitel & Ausgabe) ----
    include_chapters: bool = True
    keep_metadata: bool = True
    output_mode: Literal["alongside", "output_dir", "replace"] = "alongside"
    filename_suffix: str = "_compressed"
    output_dir: str | None = None
    skip_if_larger: bool = True
    preserve_timestamps: bool = True


class CreateJobsRequest(BaseModel):
    """Batch create encoding jobs for one or more server files."""

    files: list[str] = Field(..., min_length=1)
    options: EncodeOptions = Field(default_factory=EncodeOptions)


class CommandPreviewRequest(BaseModel):
    """Preview the exact HandBrakeCLI / FFmpeg command for given options."""

    sample_file: str = "beispiel.mkv"
    options: EncodeOptions = Field(default_factory=EncodeOptions)


class ScanFolderRequest(BaseModel):
    """Recursively collect video files inside a server directory."""

    path: str = ""
    recursive: bool = True


class BatchProbeRequest(BaseModel):
    """Probe metadata for multiple visible video files in one request."""

    paths: list[str] = Field(default_factory=list, max_length=50)


class DeleteFilesRequest(BaseModel):
    """Permanently delete one or more files or folders inside MEDIA_ROOT."""

    paths: list[str] = Field(..., min_length=1, max_length=500)
    recursive: bool = False


class SettingsUpdateRequest(BaseModel):
    """Update persistent server settings."""

    media_root: str | None = None
    output_root: str | None = None
    max_concurrent_jobs: int | None = Field(default=None, ge=1, le=8)
    default_engine: Literal["auto", "handbrake", "ffmpeg"] | None = None
    auto_update_enabled: bool | None = None
    auto_update_interval_minutes: int | None = Field(default=None, ge=5, le=1440)


class ApplyUpdateRequest(BaseModel):
    """Trigger self-update from GitHub."""

    force: bool = False
