import type { SpatialTarget } from '@/types/camera-types';

/** Render every tracking state at one display time; keep measured XYZ untouched. */
export function spatialDisplayTarget(target: SpatialTarget): SpatialTarget {
  const point = target.displayPosition;
  if (!point || ![point.x, point.y, point.z].every(Number.isFinite)) return target;
  const { x, y, z } = point;
  return {
    ...target, x, y, z,
    rangeMeters: Math.hypot(x, y, z),
    azimuthDeg: Math.atan2(x, z) * 180 / Math.PI,
    elevationDeg: Math.atan2(y, Math.hypot(x, z)) * 180 / Math.PI,
  };
}
