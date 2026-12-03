"""Persistence and authenticated HTTP contract tests, with no cameras or GPU."""
from http import HTTPStatus
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from types import SimpleNamespace

import numpy as np

from camera_bridge import CameraBridgeService, DetectionAnchor, DetectionCoordinator, DroneObject, SpatialUpdate, make_handler
from camera_low_latency import LatestFrameBuffer
from spatial_localization import SpatialLocalizer, default_config, validate_config


class SpatialApiTests(unittest.TestCase):
    def setUp(self):
        work = Path(__file__).resolve().parents[1] / 'work' / 'tests'
        work.mkdir(parents=True, exist_ok=True)
        self.temporary = tempfile.TemporaryDirectory(dir=work)
        self.service = object.__new__(CameraBridgeService)
        self.service._spatial_lock = threading.RLock()
        self.service._spatial_config_path = Path(self.temporary.name) / 'spatial-config.json'
        self.service._spatial_config = validate_config(default_config())
        self.service._spatial_localizer = SpatialLocalizer(self.service._spatial_config)
        self.service._spatial_cache_key = None
        self.service._spatial_cache = None
        self.token = 'spatial-api-test-token-with-32-characters'
        self.server = ThreadingHTTPServer(('127.0.0.1', 0), make_handler(self.service, self.token,
            max_snapshot_bytes=1024 * 1024, shutdown_callback=lambda: None))
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.base = f'http://127.0.0.1:{self.server.server_address[1]}'

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(2)
        self.temporary.cleanup()

    def request(self, payload=None, token=True, path='/v1/spatial/config'):
        body = None if payload is None else json.dumps(payload).encode()
        headers = {'Content-Type': 'application/json'}
        if token:
            headers['Authorization'] = f'Bearer {self.token}'
        request = urllib.request.Request(self.base + path, data=body, headers=headers)
        try:
            with urllib.request.urlopen(request, timeout=3) as response:
                return response.status, json.load(response)
        except urllib.error.HTTPError as exc:
            return exc.code, json.load(exc)

    def test_configuration_requires_existing_bridge_auth(self):
        self.assertEqual(self.request(token=False)[0], HTTPStatus.UNAUTHORIZED)

    def test_rig_update_is_persisted_and_changes_actual_camera_positions(self):
        status, payload = self.request()
        self.assertEqual(status, HTTPStatus.OK)
        config = payload['config']
        config['rig']['baselineMeters'] = 0.4
        config['rig']['midpoint']['y'] = 1.6
        config['cameras']['camera1']['pitchDeg'] = 12
        self.assertEqual(self.request({'config': config})[0], HTTPStatus.OK)
        written = json.loads(self.service._spatial_config_path.read_text(encoding='utf-8'))
        self.assertEqual(written['cameras']['camera1']['pitchDeg'], 12)
        spatial = self.service.spatial_payload({'camera1': None, 'camera2': None})
        self.assertAlmostEqual(spatial['cameras']['camera1']['x'], -0.2)
        self.assertAlmostEqual(spatial['cameras']['camera2']['x'], 0.2)
        self.assertAlmostEqual(spatial['cameras']['camera1']['y'], 1.6)
        self.assertEqual(spatial['targets'], [])
        self.assertEqual(spatial['state'], 'uncalibrated')

    def test_invalid_baseline_does_not_replace_previous_configuration(self):
        original = self.service.spatial_config_payload()['config']
        invalid = json.loads(json.dumps(original))
        invalid['rig']['baselineMeters'] = 0
        self.assertEqual(self.request({'config': invalid})[0], HTTPStatus.BAD_REQUEST)
        self.assertEqual(self.service.spatial_config_payload()['config'], original)
        self.assertFalse(self.service._spatial_config_path.exists())

    def test_extrinsics_draft_changes_runtime_only_when_saved(self):
        original = self.service.spatial_config_payload()['config']
        config = self.service.spatial_config_payload()['config']
        config['extrinsics']['enabled'] = True
        rotation = [[-1, 0, 0], [0, -1, 0], [0, 0, 1]]
        for key, center in [('camera1', [8, 1, 2]), ('camera2', [4, 1, 2])]:
            config['extrinsics'][key] = {
                'rotationCameraToBoard': rotation,
                'translationCameraInBoard': center,
            }

        path = '/v1/spatial/config/derive'
        self.assertEqual(self.request({'config': config}, token=False, path=path)[0], HTTPStatus.UNAUTHORIZED)
        status, draft = self.request({'config': config}, path=path)
        self.assertEqual(status, HTTPStatus.OK, draft)
        rig = draft['config']['rig']
        self.assertEqual(rig['geometrySource'], 'extrinsics')
        self.assertAlmostEqual(rig['baselineMeters'], 4.0)
        self.assertEqual(rig['midpoint'], {'x': 0.0, 'y': 0.0, 'z': 0.0})
        self.assertEqual(rig['cameraPositions']['camera1'], {
            'x': 2.0, 'y': 0.0, 'z': 0.0, 'side': 'left', 'distanceToOriginMeters': 2.0,
        })
        self.assertEqual(rig['cameraPositions']['camera2'], {
            'x': -2.0, 'y': 0.0, 'z': 0.0, 'side': 'right', 'distanceToOriginMeters': 2.0,
        })
        self.assertEqual(self.service.spatial_config_payload()['config'], original)
        self.assertFalse(self.service._spatial_config_path.exists())

        status, saved = self.request(draft)
        self.assertEqual(status, HTTPStatus.OK, saved)
        self.assertEqual(saved, draft)
        written = json.loads(self.service._spatial_config_path.read_text(encoding='utf-8'))
        self.assertEqual(written, saved['config'])
        spatial = self.service.spatial_payload({'camera1': None, 'camera2': None})
        self.assertEqual(spatial['cameras'], {
            key: {axis: position[axis] for axis in 'xyz'}
            for key, position in rig['cameraPositions'].items()
        })

        config['extrinsics']['camera2']['translationCameraInBoard'] = [8, 1, 2]
        self.assertEqual(self.request({'config': config}, path=path)[0], HTTPStatus.BAD_REQUEST)
        self.assertEqual(self.service.spatial_config_payload(), saved)
        self.assertEqual(json.loads(self.service._spatial_config_path.read_text(encoding='utf-8')), written)

    def test_imported_extrinsics_change_actual_range_and_survive_reload(self):
        config = default_config()
        config['rig']['geometrySource'] = 'extrinsics'
        config['extrinsics']['enabled'] = True
        for key, center in [('camera1', [1, 0, 0]), ('camera2', [-1, 0, 0])]:
            config['extrinsics'][key] = {
                'rotationCameraToBoard': [[-1, 0, 0], [0, -1, 0], [0, 0, 1]],
                'translationCameraInBoard': center,
            }
            config['cameras'][key]['intrinsics'].update(
                imageWidth=640, imageHeight=480, fx=600, fy=600, cx=320, cy=240,
                distortion=[0, 0, 0, 0, 0], source='calibrated:test',
            )
        frame = np.zeros((480, 640, 3), dtype=np.uint8)
        results = {
            key: SimpleNamespace(sequence=1, received_monotonic=10.0, frame_monotonic=10.0,
                frame=frame, objects=(DroneObject(key, .8, (u-10, 192.5, u+10, 212.5)),))
            for key, u in [('camera1', 395.0), ('camera2', 245.0)]
        }
        self.assertEqual(self.request({'config': config})[0], HTTPStatus.OK)
        first = self.service.spatial_payload(results)
        self.assertEqual(first['state'], 'ready')
        config['extrinsics']['camera2']['translationCameraInBoard'] = [-3, 0, 0]
        self.assertEqual(self.request({'config': config})[0], HTTPStatus.OK)
        second = self.service.spatial_payload(results)
        self.assertEqual(second['state'], 'ready')
        self.assertAlmostEqual(second['targets'][0]['rangeMeters'],
            first['targets'][0]['rangeMeters'] * 2, delta=.001)
        written = json.loads(self.service._spatial_config_path.read_text(encoding='utf-8'))
        restored = SpatialLocalizer(written).localize(results['camera1'], results['camera2'])
        self.assertEqual(restored['targets'], second['targets'])
        self.assertEqual(restored['cameras'], second['cameras'])

    def test_apply_clears_old_localization_and_cross_view_recovery_state(self):
        detector = DetectionCoordinator(
            {key: LatestFrameBuffer() for key in ('camera1', 'camera2')}, SimpleNamespace(),
        )
        detector.request_start()
        detector._labels = {('camera1', 'old'): 'drone1'}
        detector._recovery_anchors['camera1'] = DetectionAnchor(1, 10.0, (1, 1, 5, 5))
        detector._stereo_region_cursor['camera1'] = 3
        self.service.detection = detector
        self.service._spatial_update = SpatialUpdate(detector.generation(), {'targets': ['old']})
        self.service._spatial_cache = {'targets': ['old']}
        self.service._spatial_cache_key = 'old'
        config = self.service.spatial_config_payload()['config']
        config['rig']['baselineMeters'] = 2
        self.assertEqual(self.request({'config': config})[0], HTTPStatus.OK)
        self.assertIsNone(self.service._spatial_update)
        self.assertIsNone(self.service._spatial_cache)
        self.assertIsNone(self.service._spatial_cache_key)
        self.assertFalse(detector._labels)
        self.assertFalse(detector._recovery_anchors)
        self.assertEqual(detector._stereo_region_cursor, {'camera1': 0, 'camera2': 0})
        self.assertEqual(detector._spatial_config['rig']['baselineMeters'], 2)

    def test_inflight_old_calculation_cannot_return_old_coordinates_after_apply(self):
        started, release = threading.Event(), threading.Event()
        old_payload = {'state': 'ready', 'targets': [{'rangeMeters': 999}], 'diagnostics': {}}
        def slow_localize(_left, _right):
            started.set()
            self.assertTrue(release.wait(2))
            return old_payload
        self.service._spatial_localizer = SimpleNamespace(stream_order=None, localize=slow_localize)
        received = []
        worker = threading.Thread(target=lambda: received.append(
            self.service.spatial_payload({'camera1': None, 'camera2': None})))
        worker.start()
        try:
            self.assertTrue(started.wait(2))
            config = self.service.spatial_config_payload()['config']
            config['rig']['baselineMeters'] = 2
            self.assertEqual(self.request({'config': config})[0], HTTPStatus.OK)
        finally:
            release.set()
            worker.join(2)
        self.assertEqual(received[0]['targets'], [])
        self.assertIs(received[0], self.service._spatial_idle)
        self.assertIsNone(self.service._spatial_cache)


if __name__ == '__main__':
    unittest.main()
