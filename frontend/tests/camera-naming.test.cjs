const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

function load(name) {
  const file = path.resolve(__dirname, '../src/lib', name + '.ts');
  const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const module = { exports: {} };
  vm.runInNewContext(outputText, { module, exports: module.exports });
  return module.exports;
}

const { cameraName } = load('product-format');
const { cameraLabel } = load('camera-position');

test('all numbered camera identifiers share the CameraN display convention', () => {
  for (const number of [1, 2, 3, 12, 64]) {
    assert.equal(cameraName('camera' + number), 'Camera' + number);
    assert.equal(cameraName('C' + number), 'Camera' + number);
    assert.equal(cameraName('Camera' + number), 'Camera' + number);
    assert.equal(cameraLabel('camera' + number), 'Camera' + number);
  }
  assert.equal(cameraName('north-gate'), 'north-gate');
});
