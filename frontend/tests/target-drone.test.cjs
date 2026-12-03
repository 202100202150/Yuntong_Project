const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const THREE = require('three');
const filename = path.resolve(__dirname, '../src/lib/target-drone.ts');
const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const moduleValue = { exports: {} };
vm.runInNewContext(compiled.outputText, { module: moduleValue, exports: moduleValue.exports, require });
const { createTargetDrone, TARGET_DRONE_SPAN_METERS } = moduleValue.exports;

function rings(visual) { return visual.object.children.filter(child => child.name.startsWith('red-ripple-')); }
function ringState(visual) { return rings(visual).map(ring => [ring.scale.x, ...ring.children.map(child => child.material.opacity)]); }

test('map glyph keeps its exact metric anchor while scaling the 9 to 13 pixel symbol by three', () => {
  const visual = createTargetDrone();
  assert.deepEqual(visual.object.scale.toArray(), [3, 3, 3]);
  for (const unitsPerPixel of [0.01, 0.2, 1, 3, 20]) {
    visual.update({ x: 31, y: 145, z: -20 }, 0.7, 0, false, unitsPerPixel);
    assert.deepEqual(visual.object.position.toArray(), [31, 145, -20]);
    const pixels = TARGET_DRONE_SPAN_METERS * visual.object.scale.x / unitsPerPixel;
    assert.ok(pixels >= 27 - 1e-9 && pixels <= 39 + 1e-9);
    const previousScale = THREE.MathUtils.clamp(TARGET_DRONE_SPAN_METERS / unitsPerPixel, 9, 13) * unitsPerPixel / TARGET_DRONE_SPAN_METERS;
    assert.equal(visual.object.scale.x, previousScale * 3);
    assert.deepEqual(visual.object.scale.toArray(), [previousScale * 3, previousScale * 3, previousScale * 3]);
  }
  for (const unitsPerPixel of [undefined, 0, -1, NaN, Infinity]) {
    visual.update({ x: 31, y: 145, z: -20 }, 0.7, 0, false, unitsPerPixel);
    assert.deepEqual(visual.object.scale.toArray(), [3, 3, 3]);
  }
  assert.equal(visual.object.getObjectByName('black-quadcopter').rotation.y, 0.7);
  visual.dispose();
});

test('three small red ripples expand only with playback time and freeze when stopped', () => {
  const visual = createTargetDrone();
  assert.equal(rings(visual).length, 3);
  visual.update({ x: 0, y: 120, z: 0 }, 0, 0.2, true);
  const before = ringState(visual);
  visual.update({ x: 0, y: 120, z: 0 }, 0, 0.4, true);
  const moving = ringState(visual);
  assert.notDeepEqual(moving, before);
  visual.update({ x: 0, y: 120, z: 0 }, 0, 0.4, false);
  visual.update({ x: 0, y: 120, z: 0 }, 0, 1.4, false);
  assert.deepEqual(ringState(visual), moving);
  for (const ring of rings(visual)) {
    assert.ok(ring.scale.x * 2 <= TARGET_DRONE_SPAN_METERS * 3);
    assert.equal(ring.children[1].material.color.getHex(), 0xff2535);
  }
  visual.dispose();
});

test('resetting media time rewinds the stopped effect and disposal releases shared resources once', () => {
  const visual = createTargetDrone();
  visual.update({ x: 0, y: 110, z: 0 }, 0, 1, true);
  const moving = ringState(visual);
  visual.update({ x: 0, y: 110, z: 0 }, 0, 0, false);
  assert.notDeepEqual(ringState(visual), moving);
  const resources = new Set();
  visual.object.traverse(child => { if (child.geometry) resources.add(child.geometry); if (child.material) resources.add(child.material); });
  const counts = new Map();
  for (const resource of resources) resource.addEventListener('dispose', () => counts.set(resource, (counts.get(resource) || 0) + 1));
  const scene = new THREE.Scene(); scene.add(visual.object);
  visual.dispose(); visual.dispose();
  assert.equal(visual.object.parent, null);
  assert.equal(visual.object.children.length, 0);
  assert.equal(counts.size, resources.size);
  assert.ok([...counts.values()].every(value => value === 1));
});
