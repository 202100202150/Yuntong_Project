"""CPU geometry regressions for bounded cross-view detector recovery."""
from copy import deepcopy
import unittest

import numpy as np

import cv2

from spatial_localization import _intrinsics, _project_world, camera_pose, default_config, derive_extrinsic_config, triangulate_correspondences
from stereo_detection_recovery import filter_stereo_candidates, regions_for_reference


def calibrated_config():
    config = default_config()
    for camera in config["cameras"].values():
        camera["intrinsics"].update(imageWidth=3840, imageHeight=2160, fx=3000.0, fy=3000.0,
                                    cx=1920.0, cy=1080.0, source="calibrated:test")
    return config


def pixel(config, key, point, sizes):
    return _project_world(np.asarray([point]), *camera_pose(config, key), *_intrinsics(config, key, sizes[key]))[0][0]


def box(config, key, point, sizes, half=20):
    x, y = pixel(config, key, point, sizes)
    return (x - half, y - half, x + half, y + half)


class StereoDetectionRecoveryTests(unittest.TestCase):
    def setUp(self):
        self.config = calibrated_config()
        self.sizes = {"camera1": (3840, 2160), "camera2": (3840, 2160)}

    def test_visible_near_mid_far_ray_is_covered_in_both_directions(self):
        for missing, reference in (("camera1", "camera2"), ("camera2", "camera1")):
            reference_box = box(self.config, reference, (0, 0, 10), self.sizes)
            regions = regions_for_reference(self.config, missing, reference_box, self.sizes)
            self.assertTrue(1 <= len(regions) <= 4)
            self.assertEqual(len(regions), len(set(regions)))
            self.assertEqual(regions, regions_for_reference(self.config, missing, reference_box, self.sizes))
            centre, rotation = camera_pose(self.config, reference)
            # Use the exact reference ray through the chosen world point.
            ray = np.asarray((0, 0, 10)) - centre
            ray /= np.linalg.norm(ray)
            for distance in np.geomspace(1, 99, 201):
                point = centre + ray * distance
                x, y = pixel(self.config, missing, point, self.sizes)
                if 0 <= x < 3840 and 0 <= y < 2160:
                    self.assertTrue(any(rx <= x <= rx + w and ry <= y <= ry + h for rx, ry, w, h in regions), (missing, distance, (x, y), regions))
            for x, y, width, height in regions:
                self.assertEqual((width, height), (1600, 1280))
                self.assertTrue(0 <= x <= 3840 - width and 0 <= y <= 2160 - height)

    def test_small_sources_are_cropped_without_upscaling_or_out_of_frame_regions(self):
        sizes = {key: (1280, 720) for key in self.sizes}
        reference = box(self.config, "camera1", (0, 0, 10), sizes)
        self.assertEqual(regions_for_reference(self.config, "camera2", reference, sizes), [(0, 0, 1280, 720)])

    def test_strong_distortion_does_not_spend_crops_on_noninvertible_ray_branches(self):
        config = deepcopy(self.config)
        config["rig"]["baselineMeters"] = 5.0
        config["quality"]["maxReprojectionErrorPx"] = 20.0
        for key, yaw in (("camera1", -8), ("camera2", 8)):
            config["cameras"][key]["yawDeg"] = yaw
            config["cameras"][key]["intrinsics"].update(fx=4230.0, fy=4230.0,
                distortion=[-0.82, 1.17, -0.002, 0.001, -0.92])
        for missing, reference in (("camera1", "camera2"), ("camera2", "camera1")):
            for u, v in ((200, 200), (200, 1960), (1920, 1080), (3640, 200), (3640, 1960)):
                regions = regions_for_reference(config, missing, (u-20, v-20, u+20, v+20), self.sizes)
                norm = cv2.undistortPoints(np.array([[[float(u), float(v)]]]), *_intrinsics(config, reference, self.sizes[reference]))[0, 0]
                centre, rotation = camera_pose(config, reference)
                ray = np.append(norm, 1) @ rotation.T
                ray /= np.linalg.norm(ray)
                world = centre + np.geomspace(1, 100, 1001)[:, None] * ray
                pixels, depths = _project_world(world, *camera_pose(config, missing), *_intrinsics(config, missing, self.sizes[missing]))
                valid = (depths > 0.01) & np.isfinite(pixels).all(axis=1) & (pixels[:, 0] >= 0) & (pixels[:, 0] <= 3839) & (pixels[:, 1] >= 0) & (pixels[:, 1] <= 2159)
                pixels = pixels[valid]
                references = np.tile((u, v), (len(pixels), 1))
                first, second = (pixels, references) if missing == "camera1" else (references, pixels)
                _, stats = triangulate_correspondences(first, second, config, self.sizes)
                for x, y in pixels[stats["indices"]]:
                    self.assertTrue(any(rx <= x <= rx+w and ry <= y <= ry+h for rx, ry, w, h in regions), (missing, (u, v), (x, y), regions))
                self.assertLessEqual(len(regions), 4)

    def test_asymmetric_source_scaling_uses_each_cameras_intrinsics(self):
        sizes = {"camera1": (1920, 1080), "camera2": (1280, 720)}
        for missing, reference in (("camera1", "camera2"), ("camera2", "camera1")):
            point = (0.2, 0.1, 12)
            candidate = (box(self.config, missing, point, sizes, 10), 0.42)
            self.assertEqual(filter_stereo_candidates([candidate], [box(self.config, reference, point, sizes, 10)], missing, self.config, sizes), [candidate])
            regions = regions_for_reference(self.config, missing, box(self.config, reference, point, sizes, 10), sizes)
            x, y = pixel(self.config, missing, point, sizes)
            self.assertTrue(any(rx <= x <= rx + w and ry <= y <= ry + h for rx, ry, w, h in regions))

    def test_candidates_respect_configured_camera_order_for_either_physical_side(self):
        for camera1_left in (False, True):
            config = deepcopy(self.config)
            config["extrinsics"]["enabled"] = True
            for key, left in (("camera1", camera1_left), ("camera2", not camera1_left)):
                config["extrinsics"][key].update(rotationCameraToBoard=np.eye(3).tolist(),
                    translationCameraInBoard=[-0.305 if left else 0.305, 0, 0], source="test")
            config = derive_extrinsic_config(config)
            before = deepcopy(config)
            for missing, reference in (("camera1", "camera2"), ("camera2", "camera1")):
                candidate = (box(config, missing, (0, 0, 10), self.sizes), 0.6)
                self.assertEqual(filter_stereo_candidates([candidate], [box(config, reference, (0, 0, 10), self.sizes)], missing, config, self.sizes), [candidate])
                self.assertTrue(regions_for_reference(config, missing, box(config, reference, (0, 0, 10), self.sizes), self.sizes))
            self.assertEqual(config, before)

    def test_wrong_vertical_pair_and_negative_depth_are_rejected(self):
        missing = box(self.config, "camera2", (0, 0, 10), self.sizes)
        reference = box(self.config, "camera1", (0, 0, 10), self.sizes)
        bad_y = tuple(value + (100 if index % 2 else 0) for index, value in enumerate(missing))
        self.assertEqual(filter_stereo_candidates([(bad_y, 0.9)], [reference], "camera2", self.config, self.sizes), [])
        self.assertEqual(filter_stereo_candidates([(reference, 0.9)], [missing], "camera2", self.config, self.sizes), [])

    def test_adaptive_small_box_limit_is_stricter_than_twenty_pixels(self):
        for half, expected in ((3, False), (100, True)):
            candidate_box = box(self.config, "camera2", (0, 0, 10), self.sizes, half)
            candidate_box = tuple(value + (12 if index % 2 else 0) for index, value in enumerate(candidate_box))
            candidate = (candidate_box, 0.51)
            actual = filter_stereo_candidates([candidate], [box(self.config, "camera1", (0, 0, 10), self.sizes, half)], "camera2", self.config, self.sizes)
            self.assertEqual(bool(actual), expected)

    def test_twenty_pixel_ceiling_and_maximum_range_are_enforced(self):
        reference = box(self.config, "camera1", (0, 0, 10), self.sizes, 200)
        bad = box(self.config, "camera2", (0, 0, 10), self.sizes, 200)
        bad = tuple(value + (50 if index % 2 else 0) for index, value in enumerate(bad))
        self.assertEqual(filter_stereo_candidates([(bad, 0.8)], [reference], "camera2", self.config, self.sizes), [])
        far = (box(self.config, "camera2", (0, 0, 150), self.sizes), 0.8)
        self.assertEqual(filter_stereo_candidates([far], [box(self.config, "camera1", (0, 0, 150), self.sizes)], "camera2", self.config, self.sizes), [])

    def test_duplicate_ambiguous_candidates_are_not_arbitrarily_selected(self):
        candidate = (box(self.config, "camera2", (0, 0, 10), self.sizes), 0.6)
        self.assertEqual(filter_stereo_candidates([candidate, (candidate[0], 0.7)], [box(self.config, "camera1", (0, 0, 10), self.sizes)], "camera2", self.config, self.sizes), [])

    def test_missing_calibration_bad_aspect_and_partial_boxes_disable_recovery(self):
        reference = box(self.config, "camera1", (0, 0, 10), self.sizes)
        for config, sizes, bbox in (
            (default_config(), self.sizes, reference),
            (self.config, {"camera1": (1920, 1200), "camera2": (3840, 2160)}, reference),
            (self.config, self.sizes, (0, 20, 40, 60)),
            (self.config, self.sizes, (20, 20, float("nan"), 60)),
        ):
            self.assertEqual(regions_for_reference(config, "camera2", bbox, sizes), [])
            self.assertEqual(filter_stereo_candidates([((30, 30, 50, 50), 0.5)], [bbox], "camera2", config, sizes), [])


if __name__ == "__main__":
    unittest.main()
