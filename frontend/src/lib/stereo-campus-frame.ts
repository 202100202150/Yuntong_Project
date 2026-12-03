import type { SpatialPoint } from '@/types/camera-types';
import type { SceneConfig } from '@/types/monitor';

export interface StereoCampusFrame {
  origin: SpatialPoint;
  /** Campus-space directions for the user's X forward, Y left, Z up axes. */
  xAxis: SpatialPoint;
  yAxis: SpatialPoint;
  zAxis: SpatialPoint;
  mapBaselineMeters: number;
  baselineMeters: number;
  scale: number;
  /** A sloping rooftop baseline makes local Z the closest orthogonal world-up. */
  upTiltDeg: number;
}

const finite = (point: SpatialPoint | undefined): point is SpatialPoint =>
  !!point && [point.x, point.y, point.z].every(Number.isFinite);
const length = (point: SpatialPoint) => Math.hypot(point.x, point.y, point.z);
const scaled = (point: SpatialPoint, factor: number): SpatialPoint =>
  ({ x: point.x * factor, y: point.y * factor, z: point.z * factor });
const cross = (a: SpatialPoint, b: SpatialPoint): SpatialPoint =>
  ({ x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x });

/** Build one uniform similarity from the physical rig to the two rooftop anchors.
 *
 * The detector keeps its physical X-left/Y-up/Z-forward frame. Display coordinates
 * use X-forward/Y-left/Z-up, and are uniformly enlarged by map baseline / rig
 * baseline. No display scale is written back to calibration or triangulation.
 */
export function stereoCampusFrame(config: SceneConfig, baselineMeters?: number): StereoCampusFrame | null {
  const projection = config.stereoProjection;
  if (!projection?.enabled || !finite(projection.camera1Anchor) || !finite(projection.camera2Anchor)
    || typeof baselineMeters !== 'number' || !Number.isFinite(baselineMeters) || baselineMeters <= 0) return null;
  const first = projection.camera1Anchor, second = projection.camera2Anchor;
  const difference = { x: first.x - second.x, y: first.y - second.y, z: first.z - second.z };
  const mapBaselineMeters = length(difference);
  if (mapBaselineMeters <= 0.000001) return null;
  const yAxis = scaled(difference, 1 / mapBaselineMeters);
  // Gram-Schmidt preserves the baseline exactly while choosing the upward local
  // Z closest to the metric model's vertical. This also handles unequal roofs.
  const up = { x: -yAxis.y * yAxis.x, y: 1 - yAxis.y * yAxis.y, z: -yAxis.y * yAxis.z };
  const upLength = length(up);
  if (upLength <= 0.000001) return null;
  const zAxis = scaled(up, 1 / upLength), xAxis = cross(yAxis, zAxis);
  const scale = mapBaselineMeters / baselineMeters;
  if (!Number.isFinite(scale)) return null;
  return {
    origin: { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2, z: (first.z + second.z) / 2 },
    xAxis, yAxis, zAxis, mapBaselineMeters, baselineMeters, scale,
    upTiltDeg: Math.acos(Math.min(1, Math.max(-1, zAxis.y))) * 180 / Math.PI,
  };
}

/** Physical rig point -> the campus model's Y-up coordinates. */
export function projectStereoPoint(point: SpatialPoint, frame: StereoCampusFrame): SpatialPoint {
  const { origin, xAxis, yAxis, zAxis, scale } = frame;
  return {
    x: origin.x + scale * (point.z * xAxis.x + point.x * yAxis.x + point.y * zAxis.x),
    y: origin.y + scale * (point.z * xAxis.y + point.x * yAxis.y + point.y * zAxis.y),
    z: origin.z + scale * (point.z * xAxis.z + point.x * yAxis.z + point.y * zAxis.z),
  };
}

/** Enlarged map-relative coordinates; signs/angles retain their physical meaning. */
export function displayCoordinates(point: SpatialPoint, frame: StereoCampusFrame): SpatialPoint & { rangeMeters: number } {
  const x = point.z * frame.scale, y = point.x * frame.scale, z = point.y * frame.scale;
  return { x, y, z, rangeMeters: Math.hypot(x, y, z) };
}
