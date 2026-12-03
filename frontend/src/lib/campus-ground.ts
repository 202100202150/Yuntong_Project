import { Box3, Vector3, type Object3D, type Mesh } from 'three';
import type { SpatialPoint } from '@/types/camera-types';

export interface CampusGround {
  /** Model-world Y at the local terrain estimate; null means no model support. */
  groundHeight(x: number, z: number): number | null;
  /** Model units are metres. This is vertical clearance, not local-frame Z. */
  heightAboveGround(point: SpatialPoint): number | null;
  stats: { triangles: number; cells: number; buildMs: number; referenceY: number | null };
}

/** Build once after loading the unmodified campus model.
 *
 * The source groups faces by Minecraft material, rather than separating terrain
 * and buildings. Keep the lowest upward-facing face at a position, then use a
 * bounded neighbourhood's lower ground support to avoid isolated roofs/leaves.
 * This is a model-derived surface estimate, not a surveyed terrain model.
 */
export function buildCampusGround(model: Object3D): CampusGround {
  const started = performance.now();
  const cellSize = 8;
  const neighbourhoodRadius = 64;
  const maximumLocalRise = 4;
  const cells = new Map<string, number[]>();
  const vertices: number[] = [];
  const a = new Vector3(), b = new Vector3(), c = new Vector3();
  const ab = new Vector3(), ac = new Vector3(), normal = new Vector3();
  model.updateWorldMatrix(true, true);
  const bounds = new Box3().setFromObject(model);
  const key = (x: number, z: number) => `${Math.floor(x / cellSize)},${Math.floor(z / cellSize)}`;
  model.traverse(object => {
    const mesh = object as Mesh;
    if (!mesh.isMesh) return;
    const positions = mesh.geometry.getAttribute('position');
    if (!positions) return;
    const index = mesh.geometry.index;
    for (let i = 0, count = index?.count ?? positions.count; i + 2 < count; i += 3) {
      a.fromBufferAttribute(positions, index ? index.getX(i) : i).applyMatrix4(mesh.matrixWorld);
      b.fromBufferAttribute(positions, index ? index.getX(i + 1) : i + 1).applyMatrix4(mesh.matrixWorld);
      c.fromBufferAttribute(positions, index ? index.getX(i + 2) : i + 2).applyMatrix4(mesh.matrixWorld);
      normal.crossVectors(ab.subVectors(b, a), ac.subVectors(c, a));
      const magnitude = normal.length();
      if (magnitude < 1e-8 || normal.y / magnitude < .98) continue;
      const offset = vertices.length;
      vertices.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
      const minX = Math.floor(Math.min(a.x, b.x, c.x) / cellSize);
      const maxX = Math.floor(Math.max(a.x, b.x, c.x) / cellSize);
      const minZ = Math.floor(Math.min(a.z, b.z, c.z) / cellSize);
      const maxZ = Math.floor(Math.max(a.z, b.z, c.z) / cellSize);
      for (let x = minX; x <= maxX; x++) for (let z = minZ; z <= maxZ; z++) {
        const cell = `${x},${z}`;
        let bucket = cells.get(cell);
        if (!bucket) { bucket = []; cells.set(cell, bucket); }
        bucket.push(offset);
      }
    }
  });
  const triangles = new Float32Array(vertices);
  vertices.length = 0;

  function supportedHeight(x: number, z: number): number | null {
    let lowest = Infinity;
    for (const offset of cells.get(key(x, z)) ?? []) {
      const ax = triangles[offset], ay = triangles[offset + 1], az = triangles[offset + 2];
      const bx = triangles[offset + 3], by = triangles[offset + 4], bz = triangles[offset + 5];
      const cx = triangles[offset + 6], cy = triangles[offset + 7], cz = triangles[offset + 8];
      const denominator = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
      if (Math.abs(denominator) < 1e-10) continue;
      const u = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / denominator;
      const v = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / denominator;
      const w = 1 - u - v;
      if (Math.min(u, v, w) < -1e-5 || Math.max(u, v, w) > 1 + 1e-5) continue;
      lowest = Math.min(lowest, u * ay + v * by + w * cy);
    }
    return Number.isFinite(lowest) ? lowest : null;
  }

  const supportsByCell = new Map<string, { x: number; z: number; height: number }>();
  for (const [cell, offsets] of cells) {
    const [cx, cz] = cell.split(',').map(Number);
    const x = (cx + .5) * cellSize, z = (cz + .5) * cellSize;
    let lowest: { x: number; z: number; height: number } | undefined;
    for (const offset of offsets) {
      const ax = triangles[offset], ay = triangles[offset + 1], az = triangles[offset + 2];
      const bx = triangles[offset + 3], by = triangles[offset + 4], bz = triangles[offset + 5];
      const cx = triangles[offset + 6], cy = triangles[offset + 7], cz = triangles[offset + 8];
      const denominator = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
      if (Math.abs(denominator) < 1e-10) continue;
      const u = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / denominator;
      const v = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / denominator;
      const w = 1 - u - v;
      let candidate = { x, z, height: u * ay + v * by + w * cy, distance: 0 };
      if (Math.min(u, v, w) < 0 || Math.max(u, v, w) > 1) {
        candidate.distance = Infinity;
        for (const edge of [[ax, ay, az, bx, by, bz], [bx, by, bz, cx, cy, cz], [cx, cy, cz, ax, ay, az]]) {
          const [x1, y1, z1, x2, y2, z2] = edge;
          const dx = x2 - x1, dz = z2 - z1;
          const t = Math.min(1, Math.max(0, ((x - x1) * dx + (z - z1) * dz) / (dx * dx + dz * dz || 1)));
          const px = x1 + dx * t, pz = z1 + dz * t;
          const distance = Math.hypot(px - x, pz - z);
          if (distance < candidate.distance) candidate = { x: px, z: pz, height: y1 + (y2 - y1) * t, distance };
        }
      }
      if (candidate.distance <= cellSize * Math.SQRT1_2 + 1e-5 && (!lowest || candidate.height < lowest.height)) {
        lowest = candidate;
      }
    }
    if (lowest) supportsByCell.set(cell, lowest);
  }
  const supportLevels = [...supportsByCell.values()].map(sample => sample.height).sort((a, b) => a - b);
  const referenceY = supportLevels.length ? supportLevels[Math.floor(supportLevels.length / 2)] : null;

  function groundHeight(x: number, z: number): number | null {
    if (!Number.isFinite(x) || !Number.isFinite(z) || bounds.isEmpty()
      || x < bounds.min.x || x > bounds.max.x || z < bounds.min.z || z > bounds.max.z) return null;
    const direct = supportedHeight(x, z);
    // A directly supported low surface near the model's typical terrain level
    // is stronger evidence than nearby underground/basement geometry.
    if (direct !== null && referenceY !== null && direct <= referenceY + maximumLocalRise) return direct;
    const neighbours: Array<{ height: number; distance: number }> = [];
    const radius = neighbourhoodRadius, extent = Math.ceil(radius / cellSize);
    const cellX = Math.floor(x / cellSize), cellZ = Math.floor(z / cellSize);
    for (let ix = cellX - extent; ix <= cellX + extent; ix++) for (let iz = cellZ - extent; iz <= cellZ + extent; iz++) {
      const support = supportsByCell.get(`${ix},${iz}`);
      if (!support) continue;
      const distance = Math.hypot(support.x - x, support.z - z);
      if (distance > 0.01 && distance <= radius) neighbours.push({ height: support.height, distance });
    }
    // Distant lower terrain may fill a genuine hole, but cannot replace a
    // directly supported surface. Only nearby terrain can identify a local
    // roof/canopy outlier; this avoids flattening slopes into distant basins.
    const localGround = direct === null ? neighbours : neighbours.filter(item => item.distance <= 24);
    if (localGround.length < 2) return direct;
    localGround.sort((first, second) => first.height - second.height);
    const lowerQuartile = localGround[Math.floor((localGround.length - 1) * .25)].height;
    if (direct !== null && direct <= lowerQuartile + maximumLocalRise) return direct;
    // Use the supported lower ground cluster, not a distant roof's elevation.
    const supports = localGround.filter(item => item.height <= lowerQuartile + 1.5);
    let numerator = 0, denominator = 0;
    for (const item of supports) {
      const weight = 1 / (item.distance * item.distance);
      numerator += weight * item.height; denominator += weight;
    }
    return denominator ? numerator / denominator : null;
  }

  return {
    groundHeight,
    heightAboveGround(point) {
      if (![point.x, point.y, point.z].every(Number.isFinite)) return null;
      const ground = groundHeight(point.x, point.z);
      return ground === null ? null : Math.max(0, point.y - ground);
    },
    stats: { triangles: triangles.length / 9, cells: cells.size, buildMs: performance.now() - started, referenceY },
  };
}
