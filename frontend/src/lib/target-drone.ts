import * as THREE from 'three';

type Point = { x: number; y: number; z: number };

/** Width of the glyph before the optional screen-size compensation. */
export const TARGET_DRONE_SPAN_METERS = 1.84;

export interface TargetDroneVisual {
  object: THREE.Group;
  /** Heading is a Y-axis rotation: zero points along the model's positive Z. */
  update(point: Point, headingRadians: number, elapsedSeconds: number, playing: boolean, unitsPerPixel?: number): void;
  dispose(): void;
}

/** Small, self-contained map glyph; it never adds a future path or changes XYZ. */
export function createTargetDrone(): TargetDroneVisual {
  const object = new THREE.Group();
  object.name = 'target-drone';
  const aircraft = new THREE.Group();
  aircraft.name = 'black-quadcopter';
  object.add(aircraft);

  // Like the existing map target markers, the tiny glyph draws over the model.
  // Screen compensation affects the symbol only, never its metric position.
  // The campus contains transparent voxel surfaces. Use their render queue so
  // those surfaces cannot paint over the map symbol after its opaque pass.
  const black = new THREE.MeshBasicMaterial({ color: 0x101113, transparent: true, opacity: 1, depthTest: false, depthWrite: false, toneMapped: false });
  const charcoal = new THREE.MeshBasicMaterial({ color: 0x292b30, transparent: true, opacity: 1, depthTest: false, depthWrite: false, toneMapped: false });
  const add = (geometry: THREE.BufferGeometry, material: THREE.MeshBasicMaterial, parent: THREE.Group = aircraft) => {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.renderOrder = parent === aircraft ? 32 : 30;
    parent.add(mesh);
    return mesh;
  };
  const body = add(new THREE.BoxGeometry(0.36, 0.18, 0.62), black);
  body.position.y = 0.02;
  const canopy = add(new THREE.BoxGeometry(0.27, 0.09, 0.35), charcoal);
  canopy.position.set(0, 0.13, -0.02);
  const nose = add(new THREE.BoxGeometry(0.22, 0.12, 0.13), black);
  nose.position.set(0, -0.01, 0.35);

  const armGeometry = new THREE.CylinderGeometry(0.038, 0.045, 1, 5);
  const motorGeometry = new THREE.CylinderGeometry(0.085, 0.095, 0.13, 8);
  const bladeGeometry = new THREE.BoxGeometry(0.58, 0.021, 0.047);
  const rotors: THREE.Group[] = [];
  for (const [x, z] of [[-0.63, -0.53], [0.63, -0.53], [-0.63, 0.53], [0.63, 0.53]]) {
    const direction = new THREE.Vector3(x, 0.025, z);
    const arm = add(armGeometry, black);
    arm.position.copy(direction).multiplyScalar(0.5);
    arm.scale.y = direction.length();
    arm.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), direction.normalize());
    const motor = add(motorGeometry, black);
    motor.position.set(x, 0.055, z);
    const rotor = new THREE.Group();
    rotor.position.set(x, 0.135, z);
    rotor.rotation.y = rotors.length * 0.7;
    aircraft.add(rotor);
    const first = add(bladeGeometry, black, rotor);
    const second = add(bladeGeometry, black, rotor);
    first.renderOrder = second.renderOrder = 33;
    second.rotation.y = Math.PI / 2;
    rotors.push(rotor);
  }

  const ringGeometry = new THREE.RingGeometry(0.915, 1, 64);
  const haloGeometry = new THREE.RingGeometry(0.87, 1.04, 64);
  const ripples = Array.from({ length: 3 }, (_, index) => {
    const group = new THREE.Group();
    group.name = 'red-ripple-' + index;
    group.position.y = -0.13;
    object.add(group);
    const material = new THREE.MeshBasicMaterial({ color: 0xff2535, transparent: true, opacity: 0.6,
      side: THREE.DoubleSide, depthTest: false, depthWrite: false, toneMapped: false });
    const haloMaterial = material.clone();
    const halo = add(haloGeometry, haloMaterial, group);
    const edge = add(ringGeometry, material, group);
    halo.rotation.x = edge.rotation.x = -Math.PI / 2;
    halo.renderOrder = 29;
    edge.renderOrder = 30;
    return { group, material, haloMaterial };
  });

  let phaseTime = 0;
  let previousElapsed: number | null = null;
  let disposed = false;
  const update: TargetDroneVisual['update'] = (point, headingRadians, elapsedSeconds, playing, unitsPerPixel) => {
    if (disposed) return;
    object.visible = [point.x, point.y, point.z].every(Number.isFinite);
    if (!object.visible) return;
    object.position.set(point.x, point.y, point.z);
    aircraft.rotation.y = Number.isFinite(headingRadians) ? headingRadians : 0;
    if (typeof unitsPerPixel === 'number' && Number.isFinite(unitsPerPixel) && unitsPerPixel > 0) {
      const naturalPixels = TARGET_DRONE_SPAN_METERS / unitsPerPixel;
      const pixels = THREE.MathUtils.clamp(naturalPixels, 9, 13);
      object.scale.setScalar(pixels * unitsPerPixel / TARGET_DRONE_SPAN_METERS * 3);
    } else object.scale.setScalar(3);
    const elapsed = Number.isFinite(elapsedSeconds) ? Math.max(0, elapsedSeconds) : 0;
    if (previousElapsed === null || playing || elapsed < previousElapsed) phaseTime = elapsed;
    previousElapsed = elapsed;
    // Keep a stable map silhouette; rapidly spinning pixel-sized blades alias
    // into flicker. The surrounding ripples carry the animated flight effect.
    for (const [index, ripple] of ripples.entries()) {
      const progress = ((phaseTime / 1.65 + index / ripples.length) % 1 + 1) % 1;
      const radius = THREE.MathUtils.lerp(0.68, 2.7, progress);
      ripple.group.scale.setScalar(radius);
      ripple.material.opacity = 0.62 * Math.pow(1 - progress, 1.1);
      ripple.haloMaterial.opacity = 0.12 * Math.pow(1 - progress, 1.5);
    }
  };
  update({ x: 0, y: 0, z: 0 }, 0, 0, false);

  return {
    object,
    update,
    dispose() {
      if (disposed) return;
      disposed = true;
      object.removeFromParent();
      const geometries = new Set<THREE.BufferGeometry>();
      const materials = new Set<THREE.Material>();
      object.traverse(child => {
        if (!(child instanceof THREE.Mesh)) return;
        geometries.add(child.geometry);
        for (const material of Array.isArray(child.material) ? child.material : [child.material]) materials.add(material);
      });
      geometries.forEach(geometry => geometry.dispose());
      materials.forEach(material => material.dispose());
      object.clear();
    },
  };
}
