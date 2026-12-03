from __future__ import annotations

from fractions import Fraction
from pathlib import Path
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import av
import numpy as np

from camera_bridge import CameraBridgeService
from camera_low_latency import CameraSource, LatestFrameBuffer, OutputConfig, StatusStore, StreamConfig
from stereo_video_playback import StereoVideoPlayback


KEYS = ("camera1", "camera2")


def write_video(filename: Path, count: int, fps: int = 10) -> None:
    with av.open(str(filename), "w") as output:
        stream = output.add_stream("mpeg4", rate=fps)
        stream.width, stream.height, stream.pix_fmt = 64, 48, "yuv420p"
        for index in range(count):
            image = np.full((48, 64, 3), index * 8 % 240, dtype=np.uint8)
            frame = av.VideoFrame.from_ndarray(image, format="bgr24")
            frame.pts, frame.time_base = index, Fraction(1, fps)
            for packet in stream.encode(frame):
                output.mux(packet)
        for packet in stream.encode():
            output.mux(packet)


def wait_until(predicate, timeout: float = 2.0) -> None:
    deadline = time.monotonic() + timeout
    while not predicate():
        if time.monotonic() >= deadline:
            raise AssertionError("Timed out waiting for playback state")
        time.sleep(0.01)


class PlaybackTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory(prefix="stereo-video-")
        self.directory = Path(self.temporary.name)
        self.files = {key: self.directory / (key + ".mp4") for key in KEYS}
        self.stop = threading.Event()
        self.players = []

    def tearDown(self) -> None:
        self.stop.set()
        for player in self.players:
            player.close()
        self.temporary.cleanup()

    def player(self, counts=(15, 15), state=None):
        for key, count in zip(KEYS, counts):
            write_video(self.files[key], count)
        frames = {key: LatestFrameBuffer(history_size=8) for key in KEYS}
        state = state if state is not None else {"running": True, "modelState": "ready"}
        terminal = []
        player = StereoVideoPlayback(self.files, frames, {key: StatusStore() for key in KEYS},
            {key: SimpleNamespace() for key in KEYS}, self.stop, lambda: dict(state),
            lambda *event: terminal.append(event))
        self.players.append(player)
        return player, frames, state, terminal

    def test_static_posters_do_not_advance_without_start(self):
        player, frames, _, _ = self.player()
        player.start()
        before = {key: frames[key].latest() for key in KEYS}
        time.sleep(0.15)
        self.assertEqual(player.snapshot()["state"], "ready")
        self.assertEqual(player.snapshot()["positionSeconds"], 0)
        for key in KEYS:
            self.assertIs(frames[key].latest(), before[key])
        self.assertEqual(player.snapshot()["videos"], {key: key + ".mp4" for key in KEYS})

    def test_model_loading_does_not_consume_the_clip(self):
        state = {"running": True, "modelState": "loading"}
        player, frames, _, _ = self.player(state=state)
        player.start()
        player.play()
        time.sleep(0.15)
        self.assertEqual(player.snapshot()["positionSeconds"], 0)
        self.assertEqual([frames[key].latest().sequence for key in KEYS], [1, 1])
        state["modelState"] = "ready"
        wait_until(lambda: all(frames[key].latest().sequence >= 3 for key in KEYS))
        self.assertEqual(player.snapshot()["state"], "playing")
        self.assertLess(player.snapshot()["positionSeconds"], 0.5)

    def test_pacing_uses_one_capture_clock_and_does_not_decode_to_end(self):
        player, frames, _, _ = self.player()
        player.start()
        player.play()
        wait_until(lambda: all(frames[key].latest().sequence >= 4 for key in KEYS))
        player.pause()
        left = {packet.pts_seconds: packet for packet in frames["camera1"].recent_snapshots() if packet.sequence > 1}
        right = {packet.pts_seconds: packet for packet in frames["camera2"].recent_snapshots() if packet.sequence > 1}
        common = left.keys() & right.keys()
        self.assertGreaterEqual(len(common), 2)
        for pts in common:
            first, second = left[pts], right[pts]
            self.assertAlmostEqual(first.received_monotonic - first.pts_backlog_seconds,
                                   second.received_monotonic - second.pts_backlog_seconds, places=6)
        self.assertLess(frames["camera1"].latest().sequence, 10)
        self.assertLess(player.snapshot()["positionSeconds"], 0.7)

    def test_pause_freezes_sequences_and_resume_keeps_media_position(self):
        player, frames, _, _ = self.player()
        player.start()
        player.play()
        wait_until(lambda: player.snapshot()["positionSeconds"] > 0.16)
        player.pause()
        paused = player.snapshot()["positionSeconds"]
        sequences = [frames[key].latest().sequence for key in KEYS]
        time.sleep(0.18)
        self.assertEqual([frames[key].latest().sequence for key in KEYS], sequences)
        self.assertEqual(player.snapshot()["positionSeconds"], paused)
        self.assertEqual(player.snapshot()["state"], "paused")
        player.play()
        wait_until(lambda: player.snapshot()["positionSeconds"] > paused + 0.12)
        self.assertTrue(all(frames[key].latest().sequence > sequence for key, sequence in zip(KEYS, sequences)))
        self.assertGreater(frames["camera1"].latest().pts_seconds, 0.1)

    def test_shorter_clip_ends_both_without_loop_and_can_restart(self):
        player, frames, _, terminal = self.player(counts=(3, 10))
        player.start()
        player.play()
        wait_until(lambda: player.snapshot()["state"] == "ended")
        self.assertEqual(len(terminal), 1)
        self.assertEqual(terminal[0][0], "ended")
        sequences = [frames[key].latest().sequence for key in KEYS]
        self.assertLess(frames["camera2"].latest().pts_seconds, 0.5)
        time.sleep(0.15)
        self.assertEqual([frames[key].latest().sequence for key in KEYS], sequences)
        player.play()
        wait_until(lambda: player.snapshot()["state"] == "playing")
        self.assertLess(player.snapshot()["positionSeconds"], 0.2)
        self.assertFalse(player.terminal_is_current(terminal[0][2]))
        wait_until(lambda: player.snapshot()["state"] == "ended")
        self.assertEqual(len(terminal), 2)

    def test_detection_failure_stops_the_playback_clock(self):
        player, frames, state, terminal = self.player()
        player.start()
        player.play()
        wait_until(lambda: player.snapshot()["positionSeconds"] > 0.1)
        state.update(running=False, modelState="error")
        wait_until(lambda: player.snapshot()["state"] == "error")
        sequences = [frames[key].latest().sequence for key in KEYS]
        time.sleep(0.15)
        self.assertEqual([frames[key].latest().sequence for key in KEYS], sequences)
        self.assertEqual(terminal[-1][0], "error")

    def test_second_file_decode_failure_does_not_publish_partial_pair(self):
        write_video(self.files["camera1"], 4)
        self.files["camera2"].write_bytes(b"not a video")
        frames = {key: LatestFrameBuffer() for key in KEYS}
        with self.assertRaises(Exception):
            StereoVideoPlayback(self.files, frames, {key: StatusStore() for key in KEYS},
                {key: SimpleNamespace() for key in KEYS}, self.stop, lambda: {}, lambda *_: None)
        self.assertTrue(all(frames[key].latest() is None for key in KEYS))

    def test_stale_terminal_transition_cannot_stop_a_new_play_request(self):
        player, _, _, terminal = self.player()
        player.play()
        old_generation = player._generation
        player.pause()
        player.play()
        player._finish("ended", expected_generation=old_generation)
        self.assertEqual(terminal, [])
        self.assertTrue(player._desired)


class BridgeVideoTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="bridge-video-")
        self.directory = Path(self.temporary.name)
        self.files = {key: self.directory / (key + ".mp4") for key in KEYS}
        for filename in self.files.values():
            write_video(filename, 4)
        self.service = None

    def tearDown(self):
        if self.service is not None:
            self.service.shutdown()
        self.temporary.cleanup()

    def create_service(self):
        class FakeDetector:
            def load(self): pass
            def detect(self, _image): return []
            def close(self): pass
        sources = [CameraSource(key, key, StreamConfig(
            host="192.0.2.1", port=554, username="test", password="test", channel=1,
            stream_name="main", transport="tcp", path=None, connect_timeout=1, read_timeout=1,
            analyzeduration_us=100000, probesize=65536, buffer_size=131072,
            decoder_threads=0, hwaccel="none", max_backlog_seconds=1.5, backlog_frames=5)) for key in KEYS]
        outputs = {key: OutputConfig(self.directory/key, self.directory/key, "png", 90, 3, "mp4", 16, False) for key in KEYS}
        with patch("camera_bridge.StreamWorker") as worker:
            service = CameraBridgeService(sources, outputs, model_path=Path("unused.onnx"),
                preview_width=64, preview_height=48, preview_jpeg_quality=85,
                preview_max_fps=30, detector=FakeDetector(), video_files=self.files,
                spatial_config_path=self.directory/"spatial-config.json")
            worker.assert_not_called()
        self.service = service
        service.start()
        return service

    def test_old_static_poster_is_previewable_and_has_no_detections(self):
        service = self.create_service()
        time.sleep(0.35)
        pair = service.preview_pair(after_camera1=0, after_camera2=0, wait_timeout=0, epoch="")
        self.assertIsNotNone(pair)
        status = service.status_payload()
        self.assertEqual(status["source"]["state"], "ready")
        self.assertEqual(status["source"]["generation"], pair.epoch)
        self.assertFalse(status["detection"]["running"])
        self.assertEqual(status["spatial"]["targets"], [])
        self.assertTrue(all(runtime.worker is None for runtime in service.cameras.values()))

    def test_monitor_start_stop_and_eof_control_both_video_and_detection(self):
        service = self.create_service()
        self.assertTrue(service.start_detection()["detection"]["running"])
        wait_until(lambda: service.input_source_payload()["state"] == "playing")
        stopped = service.stop_detection()
        self.assertFalse(stopped["detection"]["running"])
        self.assertEqual(stopped["source"]["state"], "paused")
        sequences = [service.cameras[key].frames.latest().sequence for key in KEYS]
        time.sleep(0.1)
        self.assertEqual([service.cameras[key].frames.latest().sequence for key in KEYS], sequences)
        service.start_detection()
        wait_until(lambda: service.input_source_payload()["state"] == "ended")
        self.assertFalse(service.detection.is_running())
        self.assertEqual(service.status_payload()["spatial"]["targets"], [])
        service.start_detection()
        wait_until(lambda: service.input_source_payload()["state"] == "playing")
        self.assertTrue(service.detection.is_running())


if __name__ == "__main__":
    unittest.main()
