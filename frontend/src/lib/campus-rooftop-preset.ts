import type { StereoProjection } from '@/types/monitor';

/** Outdoor optical centres on the marked south platform, in model metres.
 * The screenshot midpoint/direction is retained; separation is the imported
 * 2026-12-02 baseline. Model surface + 1.5 m is a display height assumption.
 * Keep the export name for existing registration consumers.
 */
export function createRooftopProjection(): StereoProjection {
  return {
    enabled: true,
    camera1Anchor: { x: 5.679270421705731, y: 23.40737495686234, z: -85.2695827157488 },
    camera2Anchor: { x: -24.78595097387044, y: 23.36935316621078, z: -85.51574265249663 },
  };
}
