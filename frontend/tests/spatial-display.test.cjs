const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const file = path.resolve(__dirname, '../src/lib/spatial-display.ts');
const compiled = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const moduleValue = { exports: {} };
vm.runInNewContext(compiled.outputText, { module: moduleValue, exports: moduleValue.exports });
const { spatialDisplayTarget } = moduleValue.exports;
const measured = { id: 'drone1', x: 0, y: 0, z: 5, rangeMeters: 5, azimuthDeg: 0,
  elevationDeg: 0, trackingState: 'measured', measurementAgeMs: 140 };

test('display compensation moves the readout and marker together without overwriting measured XYZ', () => {
  const sample = { ...measured, displayPosition: { x: 12, y: 0, z: 5 }, displayCompensated: true };
  const displayed = spatialDisplayTarget(sample);
  assert.equal(displayed.rangeMeters, 13);
  assert.equal(displayed.x, 12);
  assert.equal(displayed.elevationDeg, 0);
  assert.ok(displayed.azimuthDeg > 67 && displayed.azimuthDeg < 68);
  assert.equal(sample.x, 0);
  assert.equal(sample.rangeMeters, 5);
  assert.equal(displayed.measurementAgeMs, 140);
  assert.equal(displayed.trackingState, 'measured');
});

test('legacy measurements and invalid display points retain the real measurement', () => {
  assert.equal(spatialDisplayTarget(measured), measured);
  const invalid = { ...measured, displayPosition: { x: NaN, y: 0, z: 5 } };
  assert.equal(spatialDisplayTarget(invalid), invalid);
});
