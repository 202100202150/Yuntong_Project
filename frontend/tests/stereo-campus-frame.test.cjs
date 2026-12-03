const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const loaded = new Map();
function load(name) {
  const file = path.resolve(__dirname, '../src/lib', name + '.ts');
  if (loaded.has(file)) return loaded.get(file);
  const module = { exports: {} };
  loaded.set(file, module.exports);
  const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  vm.runInNewContext(outputText, { module, exports: module.exports,
    require: reference => reference.startsWith('./') ? load(reference.slice(2)) : require(reference),
  }, { filename: file });
  return module.exports;
}
const { stereoCampusFrame, projectStereoPoint, displayCoordinates } = load('stereo-campus-frame');
const { validRegistration, metricToCampus } = load('campus-registration');
const manual = { registered: false, origin: { x: 10, y: 20, z: 30 }, yawDeg: 90, scale: 2,
  cameraPositions: {}, cameraDirections: {} };
const config = (first = { x: 100, y: 30, z: 10 }, second = { x: -100, y: 30, z: 10 }) =>
  ({ ...manual, stereoProjection: { enabled: true, camera1Anchor: first, camera2Anchor: second } });
const near = (actual, expected, epsilon = 1e-9) => assert.ok(Math.abs(actual - expected) < epsilon, `${actual} != ${expected}`);
const nearPoint = (actual, expected) => ['x', 'y', 'z'].forEach(axis => near(actual[axis], expected[axis]));
const norm = p => Math.hypot(p.x, p.y, p.z);
const subtract = (a, b) => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
const dot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;

test('rooftop projection preserves the old manual registration and never needs its enable flag', () => {
  assert.equal(validRegistration(manual), false);
  assert.equal(validRegistration({ ...manual, registered: true }), true);
  nearPoint(metricToCampus({ x: 2, y: 3, z: 4 }, { ...manual, registered: true }), { x: 18, y: 26, z: 26 });
  const projected = config();
  assert.equal(validRegistration(projected, 5), true);
  assert.equal(projected.registered, false);
  nearPoint(metricToCampus({ x: 0, y: 0, z: 0 }, projected, 5), { x: 0, y: 30, z: 10 });
  const disabled = { ...projected, registered: true, stereoProjection: { ...projected.stereoProjection, enabled: false } };
  nearPoint(metricToCampus({ x: 2, y: 3, z: 4 }, disabled, 5), { x: 18, y: 26, z: 26 });
});

test('physical camera centres land exactly on the two rooftop optical-centre anchors', () => {
  for (const baseline of [0.61, 4.8046105607264975, 5.077667306501671, 200]) {
    const registered = config({ x: 40, y: 75, z: -20 }, { x: -35, y: 33, z: 22 });
    const frame = stereoCampusFrame(registered, baseline);
    assert.ok(frame);
    nearPoint(projectStereoPoint({ x: baseline / 2, y: 0, z: 0 }, frame), registered.stereoProjection.camera1Anchor);
    nearPoint(projectStereoPoint({ x: -baseline / 2, y: 0, z: 0 }, frame), registered.stereoProjection.camera2Anchor);
    near(frame.scale, frame.mapBaselineMeters / baseline);
  }
});

test('new X forward, Y camera1/left and Z upward axes are orthonormal and right handed', () => {
  const frame = stereoCampusFrame(config({ x: 40, y: 75, z: -20 }, { x: -35, y: 33, z: 22 }), 5);
  for (const axis of [frame.xAxis, frame.yAxis, frame.zAxis]) near(norm(axis), 1);
  near(dot(frame.xAxis, frame.yAxis), 0);
  near(dot(frame.xAxis, frame.zAxis), 0);
  near(dot(frame.yAxis, frame.zAxis), 0);
  const crossXY = { x: frame.xAxis.y * frame.yAxis.z - frame.xAxis.z * frame.yAxis.y,
    y: frame.xAxis.z * frame.yAxis.x - frame.xAxis.x * frame.yAxis.z,
    z: frame.xAxis.x * frame.yAxis.y - frame.xAxis.y * frame.yAxis.x };
  nearPoint(crossXY, frame.zAxis);
  assert.ok(frame.zAxis.y > 0);
  assert.ok(frame.upTiltDeg > 0 && frame.upTiltDeg < 90);
  nearPoint(subtract(projectStereoPoint({ x: 0, y: 0, z: 1 }, frame), frame.origin),
    { x: frame.xAxis.x * frame.scale, y: frame.xAxis.y * frame.scale, z: frame.xAxis.z * frame.scale });
});

test('all distances and displayed coordinates use one scale while azimuth and elevation stay unchanged', () => {
  const frame = stereoCampusFrame(config({ x: 40, y: 75, z: -20 }, { x: -35, y: 33, z: 22 }), 5);
  const points = [{ x: 2, y: 3, z: 10 }, { x: -7, y: -1, z: 20 }, { x: 4, y: 2, z: -3 }, { x: 0, y: 0, z: 0 }];
  for (const point of points) {
    const display = displayCoordinates(point, frame);
    near(display.x, point.z * frame.scale);
    near(display.y, point.x * frame.scale);
    near(display.z, point.y * frame.scale);
    near(display.rangeMeters, norm(point) * frame.scale);
    near(norm(subtract(projectStereoPoint(point, frame), frame.origin)), display.rangeMeters);
    near(Math.atan2(display.y, display.x), Math.atan2(point.x, point.z));
    near(Math.atan2(display.z, Math.hypot(display.x, display.y)), Math.atan2(point.y, Math.hypot(point.x, point.z)));
  }
  for (const first of points) for (const second of points) {
    near(norm(subtract(projectStereoPoint(first, frame), projectStereoPoint(second, frame))),
      norm(subtract(first, second)) * frame.scale);
  }
});

test('missing baseline or degenerate anchors cannot fall back to an invented metric mapping', () => {
  for (const baseline of [undefined, null, 0, -1, NaN, Infinity]) {
    assert.equal(stereoCampusFrame(config(), baseline), null);
    assert.equal(validRegistration({ ...config(), registered: true }, baseline), false);
    const point = metricToCampus({ x: 1, y: 2, z: 3 }, config(), baseline);
    assert.ok(['x', 'y', 'z'].every(axis => !Number.isFinite(point[axis])));
  }
  for (const invalid of [config({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }),
    config({ x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: 0 }),
    config({ x: NaN, y: 1, z: 0 }, { x: 0, y: 0, z: 0 })]) {
    assert.equal(stereoCampusFrame(invalid, 5), null);
  }
  assert.equal(stereoCampusFrame({ ...manual, stereoProjection: { enabled: true } }, 5), null);
});
