
"""Face swap (CPU or CUDA inference) with persistent face detection caching.

Only use footage and photos you have permission to process.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

import numpy as np

from .common import (
    DEFAULT_DETECTOR,
    DEFAULT_OUTPUT,
    DEFAULT_RECOGNIZER,
    DEFAULT_SOURCE_FACE,
    DEFAULT_SWAPPER,
    DEFAULT_VIDEO,
    ToolError,
    check_free_space,
    fmt_duration,
    probe_video,
    require_tool,
    resolve_output_path,
    run_ffmpeg,
    show,
)

from .detect_faces import (
    FaceAnalyzer,
    import_runtime,
    largest_face,
    load_onnx_model,
    load_source_face,
)

PROJECT_ROOT = Path(__file__).resolve().parent.parent

CACHE_DIRECTORY = PROJECT_ROOT / "output" / "face_cache"
CACHE_VERSION = 1

PROGRESS_INTERVAL = 3.0
MAX_CONSECUTIVE_ERRORS = 50


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(
        description="Face swap (CPU or CUDA) with face detection caching.",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )

    ap.add_argument(
        "--video", type=Path, default=DEFAULT_VIDEO
    )

    ap.add_argument(
        "--source-face", type=Path, default=DEFAULT_SOURCE_FACE
    )

    ap.add_argument(
        "--model", type=Path, default=DEFAULT_SWAPPER
    )

    ap.add_argument(
        "--det-model", type=Path, default=DEFAULT_DETECTOR
    )

    ap.add_argument(
        "--rec-model", type=Path, default=DEFAULT_RECOGNIZER
    )

    ap.add_argument(
        "--output", type=Path, default=DEFAULT_OUTPUT
    )

    ap.add_argument(
        "--device", choices=["cpu", "cuda"], default="cpu",
        help="Inference device; CUDA requires the GPU ONNX Runtime build.",
    )

    ap.add_argument(
        "--max-seconds", type=float, default=5.0
    )

    ap.add_argument(
        "--fps", type=float, default=20.0
    )

    ap.add_argument(
        "--scale-height", type=int, default=720
    )

    ap.add_argument(
        "--det-size", type=int, default=640
    )

    ap.add_argument(
        "--overwrite", action="store_true"
    )

    ap.add_argument(
        "--keep-temp", action="store_true"
    )

    ap.add_argument(
        "--dry-run", action="store_true"
    )

    ap.add_argument(
        "--rebuild-cache",
        action="store_true",
        help="Ignore existing face detection cache.",
    )

    ap.add_argument(
        "--no-cache",
        action="store_true",
        help="Disable face detection caching.",
    )

    ap.add_argument(
        "--prepare-cache",
        action="store_true",
        help="Prepare face detection cache without a visitor photo.",
    )

    return ap


def validate_args(args) -> None:
    if not np.isfinite(args.max_seconds) or args.max_seconds < 0:
        raise ToolError("--max-seconds must be non-negative.")

    if not np.isfinite(args.fps) or args.fps < 0:
        raise ToolError("--fps must be non-negative.")

    if args.scale_height < 0:
        raise ToolError("--scale-height must be non-negative.")

    if args.scale_height and args.scale_height < 64:
        raise ToolError("--scale-height is too small.")

    if args.det_size < 160 or args.det_size % 32:
        raise ToolError(
            "--det-size must be a multiple of 32 and at least 160."
        )

    if args.output.suffix.lower() != ".mp4":
        raise ToolError("--output must end in .mp4")

    if args.prepare_cache and args.no_cache:
        raise ToolError(
            "--prepare-cache cannot be combined with --no-cache."
        )


def target_size(
    width: int,
    height: int,
    scale_height: int,
) -> tuple[int, int]:

    if scale_height and height > scale_height:
        width = round(width * scale_height / height)
        height = scale_height

    return max(width & ~1, 2), max(height & ~1, 2)


def plan_frames(info, args):
    out_fps = min(args.fps, info.fps) if args.fps else info.fps

    total = max(
        int(round(info.nb_frames * out_fps / info.fps)),
        1,
    )

    limit = (
        max(1, int(round(args.max_seconds * out_fps)))
        if args.max_seconds
        else None
    )

    frames_planned = min(total, limit) if limit else total

    return out_fps, frames_planned, limit


def print_plan(info, out_fps, frames_planned, out_w, out_h):
    print(f"Video: {show(info.path)}")

    print(
        f"Resolution: {out_w}x{out_h} "
        f"at {out_fps:g} FPS"
    )

    print(f"Frames: {frames_planned}")

    print(
        f"Duration: "
        f"{fmt_duration(frames_planned / out_fps)}"
    )


# --------------------------------------------------
# FACE DETECTION CACHE
# --------------------------------------------------

def file_hash(file_path: Path) -> str:
    """Identify a file by its contents."""

    digest = hashlib.sha256()

    with open(file_path, "rb") as file:
        while True:
            chunk = file.read(1024 * 1024)

            if not chunk:
                break

            digest.update(chunk)

    return digest.hexdigest()


def get_cache_path(
    args,
    info,
    out_w,
    out_h,
    out_fps,
) -> Path:

    CACHE_DIRECTORY.mkdir(
        parents=True,
        exist_ok=True,
    )

    metadata = {
        "version": CACHE_VERSION,
        "video_hash": file_hash(args.video),
        "detector_hash": file_hash(args.det_model),
        "det_size": args.det_size,
        "width": out_w,
        "height": out_h,
        "fps": out_fps,
        "source_fps": info.fps,
    }

    encoded = json.dumps(
        metadata,
        sort_keys=True,
    ).encode("utf-8")

    cache_id = hashlib.sha256(encoded).hexdigest()

    return CACHE_DIRECTORY / f"{cache_id}.json"


def load_face_cache(cache_path: Path) -> dict:
    if not cache_path.exists():
        print("No face detection cache found.")
        return {}

    try:
        with open(cache_path, "r", encoding="utf-8") as file:
            cache = json.load(file)

        if not isinstance(cache, dict):
            raise ValueError("Invalid cache format.")

        print(
            f"Loaded face detection cache: "
            f"{len(cache)} frames."
        )

        return cache

    except (OSError, ValueError, TypeError) as exc:
        print(f"Could not load cache: {exc}")
        print("A new cache will be created.")

        return {}


def save_face_cache(cache_path: Path, cache: dict):
    temporary_path = cache_path.with_suffix(
        f".{os.getpid()}.tmp"
    )

    try:
        with open(
            temporary_path,
            "w",
            encoding="utf-8",
        ) as file:
            json.dump(
                cache,
                file,
                separators=(",", ":"),
            )

        os.replace(temporary_path, cache_path)

        print(
            f"Face detection cache saved: "
            f"{len(cache)} frames."
        )

    finally:
        temporary_path.unlink(missing_ok=True)


def serialize_face(face):
    """Store only actor bounding boxes and landmarks."""

    if face is None:
        return None

    if face.kps is None:
        return None

    return {
        "bbox": face.bbox.tolist(),
        "kps": face.kps.tolist(),
        "det_score": float(face.det_score),
    }


def deserialize_face(data):
    """Reconstruct the target Face used by InSwapper."""

    if data is None:
        return None

    from insightface.app.common import Face

    bbox = np.asarray(
        data["bbox"],
        dtype=np.float32,
    )

    kps = np.asarray(
        data["kps"],
        dtype=np.float32,
    )

    if bbox.shape != (4,) or kps.shape != (5, 2):
        raise ValueError("Invalid cached face dimensions.")

    if not np.isfinite(bbox).all() or not np.isfinite(kps).all():
        raise ValueError("Invalid cached face coordinates.")

    return Face(
        bbox=bbox,
        kps=kps,
        det_score=float(data["det_score"]),
    )


def get_target_face(
    analyzer,
    frame,
    frame_index,
    cache,
    use_cache,
    counts,
):
    cache_key = str(frame_index)

    # Reuse previously detected actor landmarks.
    if use_cache and cache_key in cache:
        try:
            target = deserialize_face(cache[cache_key])

            counts["cache_hits"] += 1

            return target

        except (ValueError, KeyError, TypeError):
            cache.pop(cache_key, None)

    # Detect only when this frame has not been cached.
    target = largest_face(
        analyzer.detect(frame)
    )

    counts["detections"] += 1

    if target is not None and target.kps is None:
        target = None

    if use_cache:
        cache[cache_key] = serialize_face(target)

    return target


# --------------------------------------------------
# VIDEO ENCODING
# --------------------------------------------------

def open_silent_writer(
    path,
    log_path,
    width,
    height,
    fps,
):
    cmd = [
        "ffmpeg",
        "-hide_banner",
        "-loglevel", "error",
        "-y",

        "-f", "rawvideo",
        "-pix_fmt", "bgr24",
        "-s", f"{width}x{height}",
        "-r", f"{fps:.6f}",
        "-i", "-",

        "-an",

        "-c:v", "libx264",
        "-preset", "veryfast",
        "-crf", "18",
        "-pix_fmt", "yuv420p",

        str(path),
    ]

    log = open(log_path, "wb")

    try:
        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.PIPE,
            stderr=log,
        )
    except Exception:
        log.close()
        raise

    return proc, log


def mux_audio(
    silent,
    info,
    out_path,
    duration_limit,
):
    args = [
        "-y",
        "-i", str(silent),
    ]

    if info.has_audio:
        args += [
            "-i", str(info.path),
            "-map", "0:v:0",
            "-map", "1:a:0",
            "-c:v", "copy",
            "-c:a", "aac",
            "-b:a", "192k",
            "-shortest",
        ]

        if duration_limit is not None:
            args += [
                "-t",
                f"{duration_limit:.6f}",
            ]

    else:
        print("Input scene has no audio.")

        args += [
            "-c:v", "copy",
        ]

    args += [
        "-movflags", "+faststart",
        str(out_path),
    ]

    run_ffmpeg(
        args,
        "finalizing processed video",
    )


# --------------------------------------------------
# PROGRESS
# --------------------------------------------------

def print_progress(
    counts,
    total,
    elapsed,
    final=False,
):
    done = counts["read"]

    speed = (
        done / elapsed
        if elapsed > 0
        else 0.0
    )

    percentage = (
        min(100, 100 * done / total)
        if total
        else 0
    )

    eta = ""

    if speed > 0 and total > done and not final:
        eta = (
            f" ETA "
            f"{fmt_duration((total - done) / speed)}"
        )

    print(
        f"[{percentage:5.1f}%] "
        f"frame {done}/{total} "
        f"{speed:.2f} fps "
        f"elapsed {fmt_duration(elapsed)}"
        f"{eta} "
        f"swapped {counts['swapped']} "
        f"cache hits {counts['cache_hits']} "
        f"detections {counts['detections']} "
        f"no-face {counts['no_face']} "
        f"errors {counts['errors']}",
        flush=True,
    )


# --------------------------------------------------
# MAIN PROCESSING PIPELINE
# --------------------------------------------------

def process(args) -> int:
    validate_args(args)

    cv2, _ = import_runtime()

    require_tool("ffmpeg")

    info = probe_video(args.video)

    out_fps, frames_planned, frame_limit = plan_frames(
        info,
        args,
    )

    if args.dry_run:
        from .environment import print_report, run_checks

        checks = run_checks(
            args.video,
            args.source_face,
            args.model,
            args.det_model,
            args.rec_model,
            args.output.expanduser().resolve().parent,
            device=args.device,
        )

        ready = print_report(checks)

        out_w, out_h = target_size(
            info.width,
            info.height,
            args.scale_height,
        )

        print_plan(
            info,
            out_fps,
            frames_planned,
            out_w,
            out_h,
        )

        return 0 if ready else 1

    print(
        "Only process footage and photos "
        "you have permission to use."
    )

    cap = cv2.VideoCapture(str(args.video))

    if not cap.isOpened():
        cap.release()

        raise ToolError(
            f"Could not open video: {show(args.video)}"
        )

    writer = None
    log_file = None
    tmp_dir = None
    output = None
    cache_path = None
    face_cache = {}

    success = False

    counts = {
        "read": 0,
        "swapped": 0,
        "no_face": 0,
        "errors": 0,
        "cache_hits": 0,
        "detections": 0,
    }

    try:
        ok, frame = cap.read()

        if not ok or frame is None:
            raise ToolError("Could not decode the first frame.")

        out_w, out_h = target_size(
            frame.shape[1],
            frame.shape[0],
            args.scale_height,
        )

        print_plan(
            info,
            out_fps,
            frames_planned,
            out_w,
            out_h,
        )

        if info.vfr_suspected:
            print(
                "Warning: variable frame rate detected."
            )

        use_cache = not args.no_cache

        if use_cache:
            cache_path = get_cache_path(
                args,
                info,
                out_w,
                out_h,
                out_fps,
            )

            if not args.rebuild_cache:
                face_cache = load_face_cache(cache_path)
            else:
                print("Rebuilding face detection cache.")

        print("Loading face detection model...")

        if args.prepare_cache:
            from .detect_faces import FaceDetector

            analyzer = FaceDetector(
                args.det_model,
                det_size=args.det_size,
                device=args.device,
            )

            swapper = None
            source_face = None

            print("Cache preparation mode.")
            print("No visitor photo is required.")

        else:
            analyzer = FaceAnalyzer(
                args.det_model,
                args.rec_model,
                det_size=args.det_size,
                device=args.device,
            )

            print("Loading face swap model...")

            swapper = load_onnx_model(
                args.model,
                "face swapper",
                device=args.device,
            )

            if type(swapper).__name__ != "INSwapper":
                raise ToolError(
                    "The selected model is not an InSwapper model."
                )

            print("Processing visitor photo...")

            source_face, note = load_source_face(
                analyzer,
                args.source_face,
            )

            if note:
                print(f"Warning: {note}")

            output = resolve_output_path(
                args.output,
                args.overwrite,
                protect=[
                    args.video,
                    args.source_face,
                ],
            )

            output.parent.mkdir(
                parents=True,
                exist_ok=True,
            )

            check_free_space(
                output.parent,
                int(3e6 * frames_planned / out_fps)
                + int(2e8),
            )

            tmp_dir = output.parent / (
                f".tmp_{output.stem}_{os.getpid()}"
            )

            tmp_dir.mkdir(
                parents=True,
                exist_ok=True,
            )

            silent = tmp_dir / "silent.mp4"

            writer_log = (
                tmp_dir / "ffmpeg_writer.log"
            )

            writer, log_file = open_silent_writer(
                silent,
                writer_log,
                out_w,
                out_h,
                out_fps,
            )

        src_index = 0
        consecutive_errors = 0

        start = time.monotonic()
        last_report = start

        print("Starting frame processing...")

        while frame is not None:

            # Keep the original frame selection logic.
            if (
                src_index * out_fps + 1e-6
                < counts["read"] * info.fps
            ):
                src_index += 1

                ok, frame = cap.read()

                if not ok:
                    frame = None

                continue

            if (
                frame.shape[1],
                frame.shape[0],
            ) != (out_w, out_h):

                frame = cv2.resize(
                    frame,
                    (out_w, out_h),
                    interpolation=cv2.INTER_AREA,
                )

            counts["read"] += 1

            try:
                target = get_target_face(
                    analyzer,
                    frame,
                    src_index,
                    face_cache,
                    use_cache,
                    counts,
                )

                if target is None:
                    counts["no_face"] += 1

                elif not args.prepare_cache:
                    frame = swapper.get(
                        frame,
                        target,
                        source_face,
                        paste_back=True,
                    )

                    counts["swapped"] += 1

                consecutive_errors = 0

            except Exception as exc:
                counts["errors"] += 1
                consecutive_errors += 1

                if counts["errors"] <= 5:
                    print(
                        f"Error on frame "
                        f"{counts['read']}: {exc}"
                    )

                if consecutive_errors >= MAX_CONSECUTIVE_ERRORS:
                    raise ToolError(
                        f"Too many consecutive errors: {exc}"
                    )

            if writer is not None:
                try:
                    writer.stdin.write(
                        frame.tobytes()
                    )

                except BrokenPipeError:
                    raise ToolError(
                        "FFmpeg stopped unexpectedly:\n"
                        + writer_log.read_text(
                            errors="replace"
                        )[-600:]
                    )

            now = time.monotonic()

            if now - last_report >= PROGRESS_INTERVAL:
                last_report = now

                print_progress(
                    counts,
                    frames_planned,
                    now - start,
                )

            if frame_limit and counts["read"] >= frame_limit:
                break

            src_index += 1

            ok, frame = cap.read()

            if not ok:
                frame = None

        elapsed = time.monotonic() - start

        if counts["read"] == 0:
            raise ToolError("No frames were processed.")

        print_progress(
            counts,
            frames_planned,
            elapsed,
            final=True,
        )

        if use_cache and cache_path is not None:
            if counts["detections"] > 0 or args.rebuild_cache:
                save_face_cache(
                    cache_path,
                    face_cache,
                )

        if args.prepare_cache:
            if not any(
                face is not None
                for face in face_cache.values()
            ):
                raise ToolError(
                    "No usable actor faces were detected."
                )

            if counts["errors"]:
                raise ToolError(
                    "Cache preparation had frame errors. "
                    "Run preparation again to fill missing frames."
                )

            print("Face detection preparation completed.")

            success = True

            return 0

        writer.stdin.close()

        if writer.wait() != 0:
            raise ToolError(
                "FFmpeg failed:\n"
                + writer_log.read_text(
                    errors="replace"
                )[-600:]
            )

        if counts["swapped"] == 0:
            raise ToolError(
                "No faces were swapped. "
                "Check the selected video and source photo."
            )

        print("Finalizing processed video...")

        final_tmp = tmp_dir / "final.mp4"

        duration_limit = (
            counts["read"] / out_fps
            if frame_limit
            else None
        )

        mux_audio(
            silent,
            info,
            final_tmp,
            duration_limit,
        )

        os.replace(
            final_tmp,
            output,
        )

        success = True

        print()
        print(f"Done: {show(output)}")
        print(f"Frames processed: {counts['read']}")
        print(f"Faces swapped: {counts['swapped']}")
        print(f"Cache hits: {counts['cache_hits']}")
        print(f"New detections: {counts['detections']}")
        print(f"No face: {counts['no_face']}")
        print(f"Errors: {counts['errors']}")
        print(f"Time: {fmt_duration(elapsed)}")

        if elapsed > 0:
            print(
                f"Processing speed: "
                f"{counts['read'] / elapsed:.2f} fps"
            )

        return 0

    except KeyboardInterrupt:
        print("\nProcessing interrupted.")

        return 130

    finally:
        cap.release()

        if writer is not None:
            if writer.poll() is None:
                writer.kill()
                writer.wait()

        if log_file is not None:
            log_file.close()

        if tmp_dir is not None:
            if success and not args.keep_temp:
                shutil.rmtree(
                    tmp_dir,
                    ignore_errors=True,
                )

            elif not success:
                print(
                    f"Temporary files kept in "
                    f"{show(tmp_dir)}"
                )


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)

    try:
        return process(args)

    except (ToolError, OSError) as exc:
        print(
            f"\nERROR: {exc}",
            file=sys.stderr,
        )

        return 2


if __name__ == "__main__":
    sys.exit(main())
