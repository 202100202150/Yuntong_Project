"""Bound native-resolution detector searches using the other calibrated view.

Boxes use native-frame ``(x1, y1, x2, y2)`` coordinates. Candidates retain the
detector's ``(bbox, confidence)`` format. These functions do no inference and
never change the configured camera order. The caller owns reference freshness,
frame synchronization and NMS of candidates from overlapping crops.
"""
from __future__ import annotations

import math
from typing import Any, Sequence, TypeVar

import cv2
import numpy as np

from spatial_localization import (
    CAMERA_KEYS,
    _intrinsics,
    _project_world,
    _unambiguous_matches,
    calibration_ready,
    camera_pose,
    triangulate_correspondences,
    validate_config,
)

BBox = tuple[float, float, float, float]
Region = tuple[int, int, int, int]
Candidate = tuple[BBox, float]
T = TypeVar("T", bound=Candidate)
_CROP_SIZE = (1600, 1280)
_MAX_REGIONS = 4


def _geometry(config: dict[str, Any], frame_sizes: dict[str, tuple[int, int]]) -> dict:
    config = validate_config(config)
    if not calibration_ready(config):
        raise ValueError("both cameras require calibration")
    for key in CAMERA_KEYS:
        width, height = frame_sizes[key]
        if not all(isinstance(value, int) and 0 < value <= 32768 for value in (width, height)):
            raise ValueError("frame dimensions must be positive integers")
        lens = config["cameras"][key]["intrinsics"]
        if abs(width / height / (lens["imageWidth"] / lens["imageHeight"]) - 1) > 0.02:
            raise ValueError("frame aspect ratio differs from calibration")
    return config


def _observation(bbox: Sequence[float], size: tuple[int, int]) -> tuple[tuple[float, float], float]:
    x1, y1, x2, y2 = map(float, bbox)
    width, height = size
    if not all(map(math.isfinite, (x1, y1, x2, y2))) or not (
        0 < x1 < x2 < width - 1 and 0 < y1 < y2 < height - 1
    ):
        raise ValueError("only complete finite in-frame boxes can guide recovery")
    return ((x1 + x2) / 2, (y1 + y2) / 2), math.hypot(x2 - x1, y2 - y1)


def regions_for_reference(
    config: dict[str, Any],
    missing_key: str,
    reference_bbox: BBox,
    frame_sizes: dict[str, tuple[int, int]],
) -> list[Region]:
    """Cover the visible 1..100 m reference ray with at most four native crops.

    Depths are distances along the reference camera's undistorted centre ray.
    Crops are 1600x1280 unless the source is smaller. Dense inverse-depth samples
    follow the distorted epipolar curve; a deterministic sweep covers its visible
    near, middle and distant portions without searching unrelated image rows.
    Invalid/missing calibration or incomplete reference boxes produce no search.
    """
    try:
        if missing_key not in CAMERA_KEYS:
            return []
        config = _geometry(config, frame_sizes)
        reference_key = CAMERA_KEYS[1 - CAMERA_KEYS.index(missing_key)]
        pixel, _ = _observation(reference_bbox, frame_sizes[reference_key])
        lens = _intrinsics(config, reference_key, frame_sizes[reference_key])
        normalized = cv2.undistortPoints(np.asarray(pixel, dtype=np.float64).reshape(1, 1, 2), *lens)[0, 0]
        centre, rotation = camera_pose(config, reference_key)
        ray = np.append(normalized, 1.0) @ rotation.T
        ray /= np.linalg.norm(ray)
        maximum = min(100.0, config["quality"]["maxRangeMeters"] + float(np.linalg.norm(centre)))
        if maximum < 1.0:
            return []
        distances = 1.0 / np.linspace(1.0, 1.0 / maximum, 1025)
        world = centre + distances[:, None] * ray
        missing_centre, missing_rotation = camera_pose(config, missing_key)
        projected, depth = _project_world(
            world, missing_centre, missing_rotation,
            *_intrinsics(config, missing_key, frame_sizes[missing_key]),
        )
        width, height = frame_sizes[missing_key]
        valid = (
            np.isfinite(projected).all(axis=1) & (depth > 0.01)
            & (projected[:, 0] >= 0) & (projected[:, 0] <= width - 1)
            & (projected[:, 1] >= 0) & (projected[:, 1] <= height - 1)
            & (np.linalg.norm(world, axis=1) <= config["quality"]["maxRangeMeters"])
        )
        possible = np.flatnonzero(valid)
        if not len(possible):
            return []
        # Strong polynomial lens distortion can fold an out-of-view ray back
        # into the image. Keep only the branch the localizer can invert, rather
        # than wasting crops on pixels that can never yield a valid stereo fix.
        reference_pixels = np.tile(pixel, (len(possible), 1))
        missing_pixels = projected[possible]
        pixels1, pixels2 = (missing_pixels, reference_pixels) if missing_key == "camera1" else (reference_pixels, missing_pixels)
        width_scale = max(size[0] for size in frame_sizes.values()) / 3840.0
        projection_gate = {**config, "quality": {**config["quality"], "maxReprojectionErrorPx": min(config["quality"]["maxReprojectionErrorPx"], max(2.0, 20.0 * width_scale))}}
        _, stats = triangulate_correspondences(pixels1, pixels2, projection_gate, frame_sizes)
        points = missing_pixels[stats["indices"]]
        if not len(points):
            return []
        points = points[np.lexsort((points[:, 1], points[:, 0]))]
        crop_width, crop_height = min(_CROP_SIZE[0], width), min(_CROP_SIZE[1], height)
        remaining = np.ones(len(points), dtype=bool)
        regions: list[Region] = []
        for _ in range(_MAX_REGIONS):
            if not remaining.any():
                break
            u, v = points[np.flatnonzero(remaining)[0]]
            x = int(np.clip(math.floor(u - 32), 0, width - crop_width))
            y = int(np.clip(round(v - crop_height / 2), 0, height - crop_height))
            region = (x, y, crop_width, crop_height)
            if region not in regions:
                regions.append(region)
            # Keep the projected target away from an internal crop edge, where
            # the model could see only a fragment of its body.
            left, right = x + (8 if x else 0), x + crop_width - (8 if x + crop_width < width else 0)
            top, bottom = y + (8 if y else 0), y + crop_height - (8 if y + crop_height < height else 0)
            remaining &= ~(
                (points[:, 0] >= left) & (points[:, 0] <= right)
                & (points[:, 1] >= top) & (points[:, 1] <= bottom)
            )
        return regions
    except (KeyError, TypeError, ValueError, cv2.error, np.linalg.LinAlgError):
        return []


def filter_stereo_candidates(
    candidates: Sequence[T],
    reference_boxes: Sequence[BBox],
    missing_key: str,
    config: dict[str, Any],
    frame_sizes: dict[str, tuple[int, int]],
) -> list[T]:
    """Retain model candidates passing the localizer's exact geometric gates.

    Positive depth, configured range/triangulation angle, adaptive centre-error
    limits and unique pairing match ``SpatialLocalizer.locate``. No camera swap,
    threshold reduction or synthesized detections is performed. NMS overlapping
    crop detections before calling this function: identical ambiguous pairs are
    intentionally rejected rather than selecting an arbitrary duplicate.
    """
    try:
        if missing_key not in CAMERA_KEYS or not candidates or not reference_boxes:
            return []
        config = _geometry(config, frame_sizes)
        reference_key = CAMERA_KEYS[1 - CAMERA_KEYS.index(missing_key)]
        observations = []
        for index, (bbox, _) in enumerate(candidates):
            try:
                observations.append((index, *_observation(bbox, frame_sizes[missing_key])))
            except (TypeError, ValueError):
                continue
        references = []
        for bbox in reference_boxes:
            try:
                references.append(_observation(bbox, frame_sizes[reference_key]))
            except (TypeError, ValueError):
                continue
        if not observations or not references:
            return []
        pairs = [(i, j) for i in range(len(observations)) for j in range(len(references))]
        missing_pixels = [observations[i][1] for i, _ in pairs]
        reference_pixels = [references[j][0] for _, j in pairs]
        pixels1, pixels2 = (missing_pixels, reference_pixels) if missing_key == "camera1" else (reference_pixels, missing_pixels)
        width_scale = max(width for width, _ in frame_sizes.values()) / 3840.0
        cap = min(config["quality"]["maxReprojectionErrorPx"], max(2.0, 20.0 * width_scale))
        limits = [
            min(cap, max(1.0, 4.0 * width_scale) + 0.08 * min(observations[i][2], references[j][1]))
            for i, j in pairs
        ]
        gated = {**config, "quality": {**config["quality"], "maxReprojectionErrorPx": max(limits)}}
        _, stats = triangulate_correspondences(pixels1, pixels2, gated, frame_sizes)
        indices, errors = stats["indices"], stats["reprojectionErrors"]
        valid = [match for match, index in enumerate(indices) if errors[match] <= limits[index]]
        matches = _unambiguous_matches(pairs, indices, valid, errors, max(0.5, width_scale))
        accepted = {observations[pairs[indices[match]][0]][0] for match in matches}
        return [candidate for index, candidate in enumerate(candidates) if index in accepted]
    except (KeyError, TypeError, ValueError, cv2.error, np.linalg.LinAlgError):
        return []
