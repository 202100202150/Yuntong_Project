"""Paced, pauseable local video input for the existing stereo frame buffers."""

from __future__ import annotations

from dataclasses import dataclass
import math
from pathlib import Path
import threading
import time
from typing import Any, Callable

import av

from camera_low_latency import LatestFrameBuffer, StatusStore, configure_decoder, stream_metadata


CAMERA_KEYS = ("camera1", "camera2")
MAX_PUBLISH_LATENESS = 0.25


@dataclass
class _VideoCursor:
    container: Any
    iterator: Any
    metadata: dict[str, Any]
    fps: float
    frame: Any
    first_pts: float | None
    index: int = 0
    position: float = 0.0

    @classmethod
    def open(cls, filename: Path, decoder_threads: int) -> "_VideoCursor":
        container = av.open(str(filename), mode="r")
        try:
            if not container.streams.video:
                raise ValueError("视频文件不包含视频轨道")
            stream = container.streams.video[0]
            configure_decoder(stream, decoder_threads)
            rate = stream.average_rate or stream.guessed_rate
            fps = float(rate) if rate else 25.0
            if not math.isfinite(fps) or fps <= 0:
                fps = 25.0
            iterator = iter(container.decode(stream))
            first = next(iterator)
            first_pts = float(first.pts * first.time_base) if first.pts is not None and first.time_base else None
            return cls(container, iterator, stream_metadata(stream), fps, first, first_pts)
        except BaseException:
            container.close()
            raise

    def advance(self) -> bool:
        try:
            self.frame = next(self.iterator)
        except StopIteration:
            self.frame = None
            return False
        self.index += 1
        pts = float(self.frame.pts * self.frame.time_base) if self.frame.pts is not None and self.frame.time_base else None
        position = pts - self.first_pts if pts is not None and self.first_pts is not None else self.index / self.fps
        if not math.isfinite(position) or position <= self.position:
            position = self.position + 1.0 / self.fps
        self.position = position
        return True


class StereoVideoPlayback(threading.Thread):
    """One media clock, bounded decoded lookahead, and no frames while paused.

    Each file's first decoded PTS is media time zero. This synchronizes playback,
    but does not recover a recording-time offset absent from the selected files.
    Containers and decode iterators belong to this thread after preparation.
    """

    def __init__(
        self,
        files: dict[str, Path],
        frames: dict[str, LatestFrameBuffer],
        statuses: dict[str, StatusStore],
        recorders: dict[str, Any],
        stop_event: threading.Event,
        detection_state: Callable[[], dict[str, Any]],
        on_terminal: Callable[[str, str, int], None],
        *,
        decoder_threads: dict[str, int] | None = None,
    ) -> None:
        super().__init__(name="stereo-video-playback", daemon=True)
        if set(files) != set(CAMERA_KEYS):
            raise ValueError("请选择 Camera1 和 Camera2 的两个视频文件")
        self.files = {key: Path(files[key]).resolve(strict=True) for key in CAMERA_KEYS}
        if not all(filename.is_file() for filename in self.files.values()):
            raise ValueError("选择的视频文件不存在")
        self.frames, self.statuses, self.recorders = frames, statuses, recorders
        self.stop_event = stop_event
        self.detection_state = detection_state
        self.on_terminal = on_terminal
        self.decoder_threads = decoder_threads or {}
        self._condition = threading.Condition()
        self._cursors: dict[str, _VideoCursor] = {}
        self._desired = False
        self._state = "ready"
        self._error = ""
        self._position = 0.0
        self._origin: float | None = None
        self._generation = 0
        self._rewind = False
        self._ending_at: float | None = None
        self._prepare()

    def _prepare(self) -> None:
        self._close_cursors()
        opened: dict[str, _VideoCursor] = {}
        try:
            for key in CAMERA_KEYS:
                opened[key] = _VideoCursor.open(self.files[key], self.decoder_threads.get(key, 0))
            # Validate both images before exposing either camera's new input.
            posters = {key: cursor.frame.to_ndarray(format="bgr24") for key, cursor in opened.items()}
        except BaseException:
            for cursor in opened.values():
                cursor.container.close()
            raise
        self._cursors = opened
        self._ending_at = None
        now = time.monotonic()
        for key, cursor in opened.items():
            self.frames[key].clear()
            self.frames[key].publish(posters[key], now, 0.0, 0.0)
            self.statuses[key].update(state="streaming", error="", frames_decoded=0, decode_fps=0.0, **cursor.metadata)

    def _close_cursors(self) -> None:
        for cursor in self._cursors.values():
            cursor.container.close()
        self._cursors = {}

    def play(self) -> None:
        with self._condition:
            if self._desired:
                return
            self._generation += 1
            if self._state in ("ended", "error"):
                self._position = 0.0
                self._rewind = True
                self._state = "ready"
            self._error = ""
            self._desired = True
            self._condition.notify_all()

    def pause(self, expected_generation: int | None = None) -> None:
        with self._condition:
            if expected_generation is not None and expected_generation != self._generation:
                return
            if self._origin is not None:
                self._position = max(self._position, time.monotonic() - self._origin)
            self._origin = None
            self._generation += 1
            self._desired = False
            if self._state not in ("ready", "ended", "error"):
                self._state = "paused"
            self._condition.notify_all()

    def snapshot(self) -> dict[str, Any]:
        with self._condition:
            position = max(self._position, time.monotonic() - self._origin) if self._origin is not None else self._position
            return {
                "mode": "video", "state": self._state,
                "positionSeconds": round(position, 3),
                "videos": {key: filename.name for key, filename in self.files.items()},
                "error": self._error,
            }

    def terminal_is_current(self, generation: int) -> bool:
        with self._condition:
            return self._generation == generation and not self._desired and self._state in ("ended", "error")

    def _finish(self, state: str, error: str = "", expected_generation: int | None = None) -> None:
        with self._condition:
            if not self._desired or (expected_generation is not None and expected_generation != self._generation):
                return
            if self._origin is not None:
                self._position = max(self._position, time.monotonic() - self._origin)
            self._origin = None
            self._desired = False
            self._state, self._error = state, error
            generation = self._generation
        # The bridge checks this generation under its input-control lock. An old
        # EOF callback therefore cannot stop a concurrently requested new replay.
        self.on_terminal(state, error, generation)

    def _step(self) -> None:
        with self._condition:
            if not self._desired:
                self._condition.wait(timeout=0.02)
                return
            generation = self._generation
            rewind = self._rewind
            self._rewind = False
        if rewind:
            self._prepare()
        state = self.detection_state()
        if not state.get("running"):
            if state.get("modelState") == "error":
                self._finish("error", "检测服务异常，视频已停止", generation)
            else:
                self.pause(generation)
            return
        if state.get("modelState") != "ready":
            self.stop_event.wait(0.02)
            return
        with self._condition:
            if not self._desired or generation != self._generation:
                return
            now = time.monotonic()
            if self._origin is None:
                self._origin = now - self._position
                self._state = "playing"
            media_now = now - self._origin
            if self._ending_at is not None and media_now >= self._ending_at:
                end = True
            else:
                end = False
                available = [(cursor.position, key) for key, cursor in self._cursors.items() if cursor.frame is not None]
                if not available:
                    end = True
                else:
                    position, key = min(available)
                    if self._ending_at is not None and position >= self._ending_at:
                        self._condition.wait(timeout=min(0.02, max(0.0, self._ending_at - media_now)))
                        return
                    due = self._origin + position
                    delay = due - now
                    if delay > 0:
                        self._condition.wait(timeout=min(0.02, delay))
                        return
        if end:
            self._finish("ended", expected_generation=generation)
            return
        cursor = self._cursors[key]
        # Drop overdue media instead of relabeling stale content as a new live
        # capture. The next PTS can catch up without an unbounded image queue.
        image = cursor.frame.to_ndarray(format="bgr24") if now - due <= MAX_PUBLISH_LATENESS else None
        with self._condition:
            if not self._desired or generation != self._generation:
                return
            received = time.monotonic()
            if image is not None and received - due <= MAX_PUBLISH_LATENESS:
                self.frames[key].publish(image, received, position, max(0.0, received - due))
                submit = getattr(self.recorders[key], "submit_frame", None)
                if callable(submit):
                    submit(image, pts_seconds=position, frame_rate=cursor.fps)
                self.statuses[key].update(state="streaming", error="", frames_decoded=cursor.index + 1,
                                          width=image.shape[1], height=image.shape[0], decode_fps=cursor.fps)
            self._position = max(self._position, position)
        if not cursor.advance():
            ending = position + 1.0 / cursor.fps
            self._ending_at = min(self._ending_at, ending) if self._ending_at is not None else ending

    def run(self) -> None:
        try:
            while not self.stop_event.is_set():
                with self._condition:
                    generation = self._generation
                try:
                    self._step()
                except Exception:
                    self._finish("error", "视频解码失败，请重新接入有效的视频文件", generation)
        finally:
            self._close_cursors()

    def close(self) -> None:
        self.pause()
        if self.is_alive():
            self.join(timeout=3.0)
        else:
            self._close_cursors()
