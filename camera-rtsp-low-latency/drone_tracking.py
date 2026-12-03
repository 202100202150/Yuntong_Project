"""Filter paired 3D observations and bridge only short, explicit tracking gaps."""

from dataclasses import dataclass
import math
import os
from typing import Any

import numpy as np


@dataclass
class _Track:
    target: dict[str, Any]
    position: np.ndarray
    observed: np.ndarray
    observed_at: float
    velocity: np.ndarray
    covariance: np.ndarray
    first_observed_at: float
    hits: int = 1
    display_position: np.ndarray | None = None
    render_position: np.ndarray | None = None
    render_updated_at: float | None = None


class DronePositionTracker:
    """Keep identity, observation freshness and display continuity independent."""

    HOLD_SECONDS = 1.2
    FRESH_SECONDS = 0.18
    ASSOCIATION_SECONDS = 1.2
    MAX_MEASUREMENT_AGE_SECONDS = 0.6
    MAX_PREDICTION_SECONDS = 0.8
    MAX_SPEED_MPS = 30.0
    ACCELERATION_STD_MPS2 = 2.0
    INNOVATION_LIMIT = 16.27
    DISPLAY_SMOOTH_SECONDS = 0.14

    def __init__(self) -> None:
        hold = float(os.getenv('CAMERA_HOLD_SECONDS', str(self.HOLD_SECONDS)))
        if not math.isfinite(hold) or not 0 <= hold <= 3:
            raise ValueError('CAMERA_HOLD_SECONDS must be between 0 and 3')
        self.HOLD_SECONDS = hold
        self.PREDICTION_SECONDS = min(self.MAX_PREDICTION_SECONDS, 2 * hold)
        self._tracks: dict[int, _Track] = {}
        self._next_id = 1
        self._last_sample_at = -math.inf

    @staticmethod
    def _view_ids(target: dict[str, Any]) -> tuple[str, str]:
        return target["camera1Id"], target["camera2Id"]

    def update(
        self, targets: list[dict[str, Any]], sample_at: float, now: float,
    ) -> list[dict[str, Any]]:
        if (targets and sample_at > self._last_sample_at
                and 0 <= now - sample_at <= self.MAX_MEASUREMENT_AGE_SECONDS):
            self._last_sample_at = sample_at
            self._associate(targets, sample_at)
        # Empty/duplicate service polls cannot erase a confirmed identity or
        # renew its real observation time. Memory may outlive visible output,
        # so a timely observation still in inference can recover the same ID.
        self._tracks = {
            key: track for key, track in self._tracks.items()
            if now - track.observed_at <= self.ASSOCIATION_SECONDS + self.MAX_MEASUREMENT_AGE_SECONDS
        }
        output = []
        for key, track in self._tracks.items():
            if track.hits < 2:
                continue
            target = self._display(key, track, sample_at, now)
            if target is not None:
                output.append(target)
        return output

    @staticmethod
    def _measurement_covariance(point: np.ndarray, target: dict[str, Any]) -> np.ndarray:
        # These are filter weights, not a claim of absolute calibration accuracy.
        sigma = max(0.06, 0.012 * float(np.linalg.norm(point)))
        error = max(0.0, float(target.get('reprojectionErrorPx', 0.0)))
        sigma *= 1.0 + min(2.0, error / 12.0)
        return np.eye(3) * sigma * sigma

    def _predict(self, track: _Track, dt: float) -> tuple[np.ndarray, np.ndarray]:
        transition = np.eye(6)
        transition[:3, 3:] = np.eye(3) * dt
        acceleration = np.vstack((np.eye(3) * (0.5 * dt * dt), np.eye(3) * dt))
        process_noise = acceleration @ acceleration.T * self.ACCELERATION_STD_MPS2 ** 2
        state = transition @ np.concatenate((track.position, track.velocity))
        covariance = transition @ track.covariance @ transition.T + process_noise
        return state, covariance

    @staticmethod
    def _position_std(covariance: np.ndarray) -> float:
        """Largest-axis one-sigma filter uncertainty, excluding calibration bias."""
        return math.sqrt(max(0.0, float(np.linalg.eigvalsh(covariance[:3, :3])[-1])))

    def _associate(self, targets: list[dict[str, Any]], sample_at: float) -> None:
        observations = [
            np.array([target[axis] for axis in "xyz"], dtype=float)
            for target in targets
        ]
        measurement_covariances = [
            self._measurement_covariance(point, target)
            for point, target in zip(observations, targets)
        ]
        candidates = []
        claimed = set()
        predictions = {}
        for key, track in self._tracks.items():
            dt = sample_at - track.observed_at
            if not 0 < dt <= self.ASSOCIATION_SECONDS:
                continue
            old_ids = self._view_ids(track.target)
            predicted, covariance = self._predict(track, dt)
            predictions[key] = predicted, covariance
            noise = max(0.6, 0.025 * float(np.linalg.norm(track.observed)))
            limit = noise + self.MAX_SPEED_MPS * dt
            for index, (target, point) in enumerate(zip(targets, observations)):
                if not np.isfinite(point).all():
                    continue
                shared = sum(a == b for a, b in zip(old_ids, self._view_ids(target)))
                if shared:
                    claimed.add(index)
                distance = float(np.linalg.norm(point - track.observed))
                innovation = point - predicted[:3]
                innovation_covariance = covariance[:3, :3] + measurement_covariances[index]
                score = float(innovation @ np.linalg.solve(innovation_covariance, innovation))
                if distance <= limit and score <= self.INNOVATION_LIMIT:
                    candidates.append((-shared, score, key, index))

        updated = set()
        used = set()
        for negative_shared, _, key, index in sorted(candidates):
            if key in updated or index in used or (negative_shared == 0 and index in claimed):
                continue
            track = self._tracks[key]
            predicted, covariance = predictions[key]
            measurement_covariance = measurement_covariances[index]
            innovation_covariance = covariance[:3, :3] + measurement_covariance
            gain = np.linalg.solve(innovation_covariance, covariance[:, :3].T).T
            corrected = predicted + gain @ (observations[index] - predicted[:3])
            speed = float(np.linalg.norm(corrected[3:]))
            if speed > self.MAX_SPEED_MPS:
                corrected[3:] *= self.MAX_SPEED_MPS / speed
            # Joseph form preserves covariance symmetry and positive variance.
            residual_transform = np.eye(6)
            residual_transform[:, :3] -= gain
            corrected_covariance = (residual_transform @ covariance @ residual_transform.T
                                    + gain @ measurement_covariance @ gain.T)
            track.position = corrected[:3].copy()
            track.velocity = corrected[3:].copy()
            track.covariance = (corrected_covariance + corrected_covariance.T) * 0.5
            track.target = targets[index]
            track.observed = observations[index]
            track.observed_at = sample_at
            track.hits += 1
            updated.add(key)
            used.add(index)

        for index, (target, point) in enumerate(zip(targets, observations)):
            if index in used or index in claimed or not np.isfinite(point).all():
                continue
            covariance = np.eye(6) * 100.0
            covariance[:3, :3] = measurement_covariances[index]
            self._tracks[self._next_id] = _Track(
                target, point.copy(), point.copy(), sample_at,
                np.zeros(3), covariance, sample_at,
            )
            self._next_id += 1

    def _display(
        self, key: int, track: _Track, sample_at: float, now: float,
    ) -> dict[str, Any] | None:
        age = now - track.observed_at
        if age < 0:
            return None
        fresh = track.observed_at == sample_at and age <= self.FRESH_SECONDS
        motion_ready = track.hits >= 3 and track.observed_at - track.first_observed_at >= 0.12
        display_window = max(self.HOLD_SECONDS, self.PREDICTION_SECONDS)
        if not fresh and age > display_window:
            return None
        state = "measured" if fresh else "held"
        point = track.position if fresh or track.display_position is None else track.display_position
        display_point = point
        compensated = False
        covariance = track.covariance
        if motion_ready and self.HOLD_SECONDS > 0 and (fresh or age <= self.PREDICTION_SECONDS):
            # One display time basis across real corrections and coasting:
            # project a copy to now, while keeping measured XYZ at capture time.
            # Neither display compensation nor a prediction feeds the filter.
            predicted, predicted_covariance = self._predict(track, age)
            std = self._position_std(predicted_covariance)
            if std <= max(0.6, 0.08 * float(np.linalg.norm(track.position))):
                display_point = predicted[:3]
                compensated = age > 1e-9
                if not fresh:
                    point, covariance = display_point, predicted_covariance
                    state = "predicted"
            else:
                point = track.display_position if track.display_position is not None else track.position
                display_point = point
                covariance = predicted_covariance
                state = "held"
            # Uncertain motion is not permission to erase a still-valid short
            # continuity window. Freeze the last trusted display and label it
            # held, without refreshing the real observation's age or hits.
        track.display_position = display_point.copy()
        # Smooth only the presentation point. Keeping this cache separate from
        # the trusted projection preserves raw XYZ and all measurement history.
        if track.render_position is None or self.HOLD_SECONDS <= 0:
            track.render_position = display_point.copy()
        elif state != "held" and track.render_updated_at is not None and now > track.render_updated_at:
            alpha = -math.expm1(-(now - track.render_updated_at) / self.DISPLAY_SMOOTH_SECONDS)
            track.render_position += alpha * (display_point - track.render_position)
        # Held output stays motionless, but its display clock still advances so
        # the first real correction resumes with one poll's blend, not a jump.
        if track.render_updated_at is None or now > track.render_updated_at:
            track.render_updated_at = now
        x, y, z = point
        name = f"drone{key}"
        return {
            **track.target,
            "id": name,
            "label": name,
            "x": round(float(x), 4),
            "y": round(float(y), 4),
            "z": round(float(z), 4),
            "rangeMeters": round(math.hypot(x, y, z), 4),
            "azimuthDeg": round(math.degrees(math.atan2(x, z)), 3),
            "elevationDeg": round(math.degrees(math.atan2(y, math.hypot(x, z))), 3),
            "trackingState": state,
            "displayPosition": {axis: round(float(value), 4) for axis, value in zip("xyz", track.render_position)},
            "displayCompensated": compensated,
            "measurementAgeMs": round(age * 1000.0),
            "positionStdMeters": round(self._position_std(covariance), 4),
        }
