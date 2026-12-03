const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const THREE = require('three');
const filename = path.resolve(__dirname, '../src/lib/campus-ground.ts');
const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const moduleValue = { exports: {} };
vm.runInNewContext(compiled.outputText, { module: moduleValue, exports: moduleValue.exports, require, performance });
const { buildCampusGround } = moduleValue.exports;
function plane(group, x, y, z, width, depth) {
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(width, depth), new THREE.MeshBasicMaterial());
  mesh.rotation.x = -Math.PI / 2; mesh.position.set(x, y, z); group.add(mesh);
  return mesh;
}
test('vertical height uses world Y and model metres exactly once', () => {
  const model = new THREE.Group(); plane(model, 0, 3, 0, 100, 100);
  const ground = buildCampusGround(model);
  assert.ok(Math.abs(ground.groundHeight(12, -7) - 3) < 1e-5);
  assert.ok(Math.abs(ground.heightAboveGround({ x: 12, y: 43, z: -7 }) - 40) < 1e-5);
});
test('lowest upward support ignores buildings and tree canopies above terrain', () => {
  const model = new THREE.Group(); plane(model, 0, 2, 0, 100, 100);
  plane(model, 0, 70, 0, 16, 16); plane(model, 15, 9, 0, 8, 8);
  const ground = buildCampusGround(model);
  assert.equal(ground.groundHeight(0, 0), 2);
  assert.equal(ground.groundHeight(15, 0), 2);
});
test('a gap under a small roof uses nearby ground support instead of the roof', () => {
  const model = new THREE.Group();
  for (const x of [-20, 20]) for (const z of [-20, 20]) plane(model, x, 1, z, 30, 30);
  plane(model, 0, 30, 0, 10, 10);
  const ground = buildCampusGround(model);
  assert.ok(Math.abs(ground.groundHeight(0, 0) - 1) < 1e-5);
});
test('outside the model and unsupported holes stay unknown', () => {
  const model = new THREE.Group(); plane(model, -100, 0, 0, 10, 10); plane(model, 100, 0, 0, 10, 10);
  const ground = buildCampusGround(model);
  assert.equal(ground.groundHeight(500, 0), null);
  assert.equal(ground.groundHeight(0, 0), null);
  assert.equal(ground.heightAboveGround({ x: 0, y: 40, z: 0 }), null);
});
test('bounded nearby physical support fills a model hole', () => {
  const model = new THREE.Group();
  const wall = plane(model, 0, 35, 0, 12, 12); wall.rotation.x = 0;
  plane(model, 50, 2, 0, 12, 12);
  const ground = buildCampusGround(model);
  assert.equal(ground.groundHeight(0, 0), 2);
  assert.equal(ground.heightAboveGround({ x: 0, y: 82, z: 0 }), 80);
});
test('a distant depression cannot replace directly supported local terrain', () => {
  const model = new THREE.Group(); plane(model, 0, 2, 0, 10, 10);
  plane(model, 50, -20, 0, 50, 100);
  const ground = buildCampusGround(model);
  assert.equal(ground.groundHeight(0, 0), 2);
});
test('nearby underground geometry cannot replace a directly supported typical terrain level', () => {
  const model = new THREE.Group(); plane(model, 0, 2, 0, 10, 10);
  plane(model, -70, 2, 0, 80, 100); plane(model, 70, 2, 0, 80, 100);
  plane(model, -16, -9, 0, 20, 80); plane(model, 16, -9, 0, 20, 80);
  const ground = buildCampusGround(model);
  assert.equal(ground.groundHeight(0, 0), 2);
});
test('downward bottom faces do not become the terrain datum', () => {
  const model = new THREE.Group(); plane(model, 0, 2, 0, 100, 100);
  const bottom = plane(model, 0, -20, 0, 100, 100); bottom.rotation.x = Math.PI / 2;
  const ground = buildCampusGround(model);
  assert.equal(ground.groundHeight(0, 0), 2);
});
test('model transforms apply before terrain indexing', () => {
  const model = new THREE.Group(); plane(model, 0, 0, 0, 20, 20);
  model.position.set(100, 12, -50); model.scale.setScalar(2);
  const ground = buildCampusGround(model);
  assert.equal(ground.groundHeight(100, -50), 12);
  assert.equal(ground.heightAboveGround({ x: 100, y: 20, z: -50 }), 8);
});
