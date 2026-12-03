"""Metric AprilGrid observations, separate from transport and camera runtime.

Board X is right, Y is down, Z=0; origin is the upper-left corner of the
upper-left tag. This temporary board frame is independent of the scene frame.
OpenCV AprilTag dictionaries rotate the original AprilTag patterns by 180
degrees; the attached physical board has been checked explicitly for this.
"""
from __future__ import annotations

from copy import deepcopy
import json
import math
from pathlib import Path
from typing import Any

import cv2
import numpy as np


def aprilgrid_detection_available() -> bool:
    aruco = getattr(cv2, "aruco", None)
    return aruco is not None and hasattr(aruco, "ArucoDetector")


def _tag_border_contrast(gray: np.ndarray, quad: np.ndarray, border_bits: int) -> float:
    """Verify the outer black/white boundary, not a decodable inner contour."""
    square = np.array([[0, 0], [1, 0], [1, 1], [0, 1]], np.float32)
    delta = 0.35 / (6 + 2 * border_bits)
    along = np.linspace(0.2, 0.8, 13)
    def samples(offset: float) -> np.ndarray:
        return np.concatenate((
            np.column_stack((along, np.full_like(along, offset))),
            np.column_stack((np.full_like(along, 1 - offset), along)),
            np.column_stack((along, np.full_like(along, 1 - offset))),
            np.column_stack((np.full_like(along, offset), along)),
        ))
    inside, outside = samples(delta), samples(-delta)
    transform = cv2.getPerspectiveTransform(square, np.asarray(quad, np.float32))
    pixels = cv2.perspectiveTransform(
        np.concatenate((inside, outside)).astype(np.float32).reshape(-1, 1, 2), transform,
    ).reshape(-1, 2)
    values = cv2.remap(gray, pixels[:, 0].reshape(-1, 1), pixels[:, 1].reshape(-1, 1),
                       cv2.INTER_LINEAR).ravel().astype(float)
    return float(np.median(values[len(inside):] - values[:len(inside)]))


def _refine_tag_outer_corners(gray: np.ndarray, quad: np.ndarray, border_bits: int) -> np.ndarray:
    """Refine accepted contours on original pixels with a bounded cell-size window."""
    original = np.asarray(quad, np.float32).reshape(4, 2)
    lengths = np.linalg.norm(np.roll(original, -1, axis=0) - original, axis=1)
    radius = int(np.clip(np.ceil(np.min(lengths) / (6 + 2 * border_bits)), 1, 12))
    height, width = gray.shape[:2]
    if (np.any(original < radius + 1)
            or np.any(original >= np.array([width, height]) - radius - 1)):
        return original
    candidate = cv2.cornerSubPix(
        gray, original.copy().reshape(4, 1, 2), (radius, radius), (-1, -1),
        (cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_MAX_ITER, 40, 0.001),
    ).reshape(4, 2)
    ratios = np.linalg.norm(np.roll(candidate, -1, axis=0) - candidate, axis=1) / lengths
    if (not np.isfinite(candidate).all()
            or np.max(np.linalg.norm(candidate - original, axis=1)) > 1.25 * radius
            or np.min(ratios) < 0.8 or np.max(ratios) > 1.25
            or not cv2.isContourConvex(candidate)
            or cv2.contourArea(original, oriented=True) * cv2.contourArea(candidate, oriented=True) <= 0
            or _tag_border_contrast(gray, candidate, border_bits) < 20):
        return original
    return candidate


class AprilGridBoard:
    def __init__(self, config: dict[str, Any]):
        if not isinstance(config, dict) or config.get("version") != 1 or config.get("boardType") != "aprilgrid":
            raise ValueError("AprilGrid board config requires version=1 and boardType=aprilgrid")
        self.config = deepcopy(config)
        if config.get("dictionary") != "DICT_APRILTAG_36h11":
            raise ValueError("this verified board requires dictionary DICT_APRILTAG_36h11")
        if isinstance(config.get("markerBorderBits"), bool) or config.get("markerBorderBits") not in (1, 2):
            raise ValueError("markerBorderBits must explicitly be 1 or 2; the verified physical board uses 2")
        for field in ("tagRows", "tagColumns", "minCommonTags"):
            value = config.get(field)
            if isinstance(value, bool) or not isinstance(value, int) or value < 2:
                raise ValueError(f"{field} must be a positive integer >=2")
        for field in ("tagSizeMeters", "tagSpacingMeters"):
            value = config.get(field)
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value <= 0:
                raise ValueError(f"{field} must be a positive finite number in metres")
        if config.get("tagRotationDeg") not in (0, 90, 180, 270):
            raise ValueError("tagRotationDeg must be 0, 90, 180 or 270")
        rows, columns = config["tagRows"], config["tagColumns"]
        layout = config.get("idsTopToBottom")
        if not isinstance(layout, list) or len(layout) != rows or any(not isinstance(row, list) or len(row) != columns for row in layout):
            raise ValueError("idsTopToBottom must match tagRows x tagColumns")
        ids = [value for row in layout for value in row]
        if any(isinstance(value, bool) or not isinstance(value, int) or not 0 <= value < 587 for value in ids) or len(set(ids)) != len(ids):
            raise ValueError("tag IDs must be unique integers in the tag36h11 dictionary (0..586)")
        if not 4 <= config["minCommonTags"] <= len(ids):
            raise ValueError("minCommonTags must be between 4 and the board tag count")
        self._cells = {marker: (row, column) for row, line in enumerate(layout) for column, marker in enumerate(line)}
        self._detectors: dict[int, Any] = {}

    def metadata(self) -> dict[str, Any]:
        result = deepcopy(self.config)
        size, gap = result["tagSizeMeters"], result["tagSpacingMeters"]
        result.update(tagPitchMeters=size + gap,
                      patternWidthMeters=result["tagColumns"] * size + (result["tagColumns"] - 1) * gap,
                      patternHeightMeters=result["tagRows"] * size + (result["tagRows"] - 1) * gap,
                      boardFrame="X right, Y down, Z=0; upper-left tag outer upper-left corner is (0,0,0)",
                      cornerConvention="OpenCV dictionary-canonical order; tagRotationDeg maps it onto the physical board")
        return result

    def object_corners(self, marker: int) -> np.ndarray:
        if marker not in self._cells:
            raise ValueError(f"tag ID {marker} is not on the configured board")
        row, column = self._cells[marker]
        size = self.config["tagSizeMeters"]
        pitch = size + self.config["tagSpacingMeters"]
        # Physical TL, TR, BR, BL, then map to OpenCV's canonical marker order.
        offsets = np.array([[0, 0, 0], [size, 0, 0], [size, size, 0], [0, size, 0]], np.float32)
        offsets = np.roll(offsets, -self.config["tagRotationDeg"] // 90, axis=0)
        return offsets + np.array([column * pitch, row * pitch, 0], np.float32)

    def detect(self, image: np.ndarray) -> dict[int, np.ndarray]:
        if not aprilgrid_detection_available():
            raise ValueError("the application's bundled OpenCV runtime lacks aruco/AprilTag detection")
        gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY) if image.ndim == 3 else image
        border_bits = self.config["markerBorderBits"]
        merged: list[tuple[int, np.ndarray, float]] = []
        # Backlit streams need stronger adaptive thresholds. Every pass uses
        # native pixels; image scaling must never change fitted tag geometry.
        for stage, thresholds in enumerate(((7, 21), (30, 40))):
            if stage and len(merged) >= 12:
                break
            for threshold in thresholds:
                if threshold not in self._detectors:
                    parameters = cv2.aruco.DetectorParameters()
                    parameters.markerBorderBits = border_bits
                    parameters.adaptiveThreshWinSizeMax = 53
                    parameters.adaptiveThreshConstant = threshold
                    parameters.cornerRefinementMethod = cv2.aruco.CORNER_REFINE_SUBPIX
                    parameters.cornerRefinementWinSize = 5
                    dictionary = cv2.aruco.getPredefinedDictionary(cv2.aruco.DICT_APRILTAG_36h11)
                    self._detectors[threshold] = cv2.aruco.ArucoDetector(dictionary, parameters)
                corners, identifiers, _rejected = self._detectors[threshold].detectMarkers(gray)
                if identifiers is None:
                    continue
                for marker, points in zip(identifiers.reshape(-1), corners):
                    marker = int(marker)
                    if marker not in self._cells:
                        continue
                    quad = np.asarray(points, np.float32).reshape(4, 2)
                    contrast = _tag_border_contrast(gray, quad, border_bits)
                    if contrast < 20:
                        continue
                    edge = np.linalg.norm(np.roll(quad, -1, axis=0) - quad, axis=1).mean()
                    same = next((i for i, (tag, previous, _) in enumerate(merged)
                                 if tag == marker and np.linalg.norm(previous.mean(axis=0) - quad.mean(axis=0)) < 0.25 * edge), None)
                    if same is None:
                        if any(tag == marker for tag, _, _ in merged):
                            raise ValueError(f"duplicate board tag ID {marker} in one image; use one board")
                        merged.append((marker, quad.copy(), contrast))
                    elif contrast > merged[same][2]:
                        merged[same] = (marker, quad.copy(), contrast)
        return {tag: _refine_tag_outer_corners(gray, quad, border_bits)
                for tag, quad, _ in merged}

    def pair_observations(self, left: dict[int, np.ndarray], right: dict[int, np.ndarray],
                          min_common_tags: int | None = None) -> tuple[np.ndarray, np.ndarray, np.ndarray, dict]:
        minimum = self.config["minCommonTags"] if min_common_tags is None else min_common_tags
        if isinstance(minimum, bool) or not isinstance(minimum, int) or not 4 <= minimum <= len(self._cells):
            raise ValueError("minimum common tag count must be between 4 and the board tag count")
        common = sorted(set(left) & set(right) & set(self._cells))
        if len(common) < minimum:
            raise ValueError(f"only {len(common)} common board tags; at least {minimum} required")
        if len({self._cells[i][0] for i in common}) < 2 or len({self._cells[i][1] for i in common}) < 2:
            raise ValueError("common tags must cover at least two board rows and two columns")
        pixels = []
        for detected in (left, right):
            parts = [np.asarray(detected[i], np.float32).reshape(4, 2) for i in common]
            values = np.concatenate(parts).reshape(-1, 1, 2)
            if not np.isfinite(values).all():
                raise ValueError("detected tag corners must be finite pixels")
            pixels.append(values)
        objects = np.concatenate([self.object_corners(i) for i in common])
        return objects, pixels[0], pixels[1], {"commonTagIds": common, "commonTagCount": len(common),
                                               "cornerCount": len(objects), "camera1TagCount": len(left), "camera2TagCount": len(right)}


def load_tag_board(path: Path | str) -> AprilGridBoard:
    return AprilGridBoard(json.loads(Path(path).read_text(encoding="utf-8-sig")))
