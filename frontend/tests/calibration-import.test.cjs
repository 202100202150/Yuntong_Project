const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { parse, compileScript } = require('@vue/compiler-sfc');
const vue = require('vue');
const { renderToString } = require('@vue/server-renderer');

const root = path.resolve(__dirname, '../..');
const filename = path.join(root, 'frontend/src/views/DeviceManage.vue');
const { descriptor } = parse(fs.readFileSync(filename, 'utf8'), { filename });
const compiled = compileScript(descriptor, { id: 'calibration-import-test' });
const { outputText } = ts.transpileModule(compiled.content, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const clone = value => JSON.parse(JSON.stringify(value));
const savedConfig = () => clone(JSON.parse(fs.readFileSync(path.join(root, 'camera-rtsp-low-latency/spatial-config.json'), 'utf8')));
const pose = (x, source) => ({
  coordinate_unit: 'm',
  camera_to_board: { rotation_matrix: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], camera_position_in_board: [x, 0, 0] },
  source,
});

async function harness() {
  let persisted = savedConfig();
  const requests = [];
  const bridge = {
    getSpatialConfig: async () => { requests.push({ method: 'get' }); return { config: clone(persisted) }; },
    deriveSpatialConfig: async config => {
      requests.push({ method: 'derive', config: clone(config) });
      const result = clone(config);
      result.rig.geometrySource = 'extrinsics';
      result.rig.baselineMeters = Math.abs(config.extrinsics.camera1.translationCameraInBoard[0] - config.extrinsics.camera2.translationCameraInBoard[0]);
      return { config: result };
    },
    saveSpatialConfig: async config => {
      requests.push({ method: 'save', config: clone(config) });
      persisted = clone(config);
      return { config: clone(persisted), applied: true, configurationId: 'test-runtime-config' };
    },
  };
  const store = { refreshStatus: async () => { requests.push({ method: 'status' }); }, status: { cameras: {} } };
  const moduleValue = { exports: {} };
  const dependencies = {
    '@/api/camera-bridge': { cameraBridge: bridge },
    '@/lib/camera-position': { cameraLabel: id => id.replace(/^camera(\d+)$/, 'Camera$1'), originDistance: () => '0' },
    '@/stores/camera': { useCameraStore: () => store },
    '@/stores/monitor': { useMonitorStore: () => ({ devices: [] }) },
  };
  vm.runInNewContext(outputText, {
    module: moduleValue, exports: moduleValue.exports,
    require: name => dependencies[name] || require(name),
  }, { filename });
  const component = moduleValue.exports.default;
  let state;
  // Run the component's real setup in a Vue instance; handlers are invoked with
  // file-input events while rendering is irrelevant to this request/state test.
  await renderToString(vue.createSSRApp({
    setup() { state = component.setup({ embedded: true }, { expose() {} }); return () => null; },
  }));
  await state.load();
  requests.length = 0;
  const event = (value, name = 'extrinsics.json') => ({ target: { value: name, files: [{ name, text: async () => JSON.stringify(value) }] } });
  return { state, bridge, store, requests, event, persisted: () => clone(persisted) };
}

test('the first per-camera extrinsic remains pending without changing the active form or backend', async () => {
  const h = await harness();
  const original = clone(h.state.config.value);
  await h.state.importCalibrationFile(h.event(pose(3), 'C1-new.json'), 'camera1', 'extrinsic');
  assert.equal(h.state.pendingExtrinsic.value, 'camera1');
  assert.deepEqual(clone(h.state.config.value), original);
  assert.deepEqual(h.persisted(), original);
  assert.equal(h.requests.length, 0);
  assert.match(fs.readFileSync(filename, 'utf8'), /已读取 1 \/ 2[\s\S]*当前运行外参未改变/);
});

test('matching C1 and C2 imports automatically derive, persist and refresh without a save click', async () => {
  const h = await harness();
  const before = h.persisted();
  await h.state.importCalibrationFile(h.event(pose(3), 'C1-new.json'), 'camera1', 'extrinsic');
  await h.state.importCalibrationFile(h.event(pose(-3), 'C2-new.json'), 'camera2', 'extrinsic');
  assert.deepEqual(h.requests.map(r => r.method), ['derive', 'save', 'status']);
  assert.equal(h.persisted().rig.baselineMeters, 6);
  assert.deepEqual(h.persisted().extrinsics.camera1.translationCameraInBoard, [3, 0, 0]);
  assert.deepEqual(h.persisted().extrinsics.camera2.translationCameraInBoard, [-3, 0, 0]);
  assert.deepEqual(h.persisted().cameras, before.cameras);
  assert.deepEqual(h.persisted().quality, before.quality);
  assert.equal(h.state.pendingExtrinsic.value, null);
  assert.match(h.state.success.value, /已保存并应用/);
  assert.equal(h.state.error.value, '');
});

test('replacing the first file and C2-first ordering still commit only the two new camera poses', async () => {
  const h = await harness();
  await h.state.importCalibrationFile(h.event(pose(-2), 'C2-first.json'), 'camera2', 'extrinsic');
  await h.state.importCalibrationFile(h.event(pose(-4), 'C2-replaced.json'), 'camera2', 'extrinsic');
  assert.equal(h.requests.length, 0);
  await h.state.importCalibrationFile(h.event(pose(4), 'C1-second.json'), 'camera1', 'extrinsic');
  assert.equal(h.persisted().rig.baselineMeters, 8);
  assert.equal(h.persisted().extrinsics.camera2.source, 'C2-replaced.json');
  assert.equal(h.requests.filter(r => r.method === 'save').length, 1);
});

test('a rejected backend application keeps the current config and first file, allowing second-file retry', async () => {
  const h = await harness();
  const before = h.persisted();
  await h.state.importCalibrationFile(h.event(pose(3)), 'camera1', 'extrinsic');
  const save = h.bridge.saveSpatialConfig;
  h.bridge.saveSpatialConfig = async () => { throw new Error('定位服务拒绝外参'); };
  await h.state.importCalibrationFile(h.event(pose(-3)), 'camera2', 'extrinsic');
  assert.deepEqual(clone(h.state.config.value), before);
  assert.deepEqual(h.persisted(), before);
  assert.equal(h.state.pendingExtrinsic.value, 'camera1');
  assert.equal(h.state.success.value, '');
  assert.match(h.state.error.value, /定位服务拒绝外参/);
  h.bridge.saveSpatialConfig = save;
  await h.state.importCalibrationFile(h.event(pose(-3)), 'camera2', 'extrinsic');
  assert.equal(h.persisted().rig.baselineMeters, 6);
  assert.equal(h.state.pendingExtrinsic.value, null);
});

test('complete config file import automatically saves and applies the returned normalized config', async () => {
  const h = await harness();
  const config = h.persisted();
  config.extrinsics.camera1.translationCameraInBoard = [4, 0, 0];
  config.extrinsics.camera2.translationCameraInBoard = [-4, 0, 0];
  await h.state.importConfig(h.event({ config }, 'spatial-config.json'));
  assert.deepEqual(h.requests.map(r => r.method), ['derive', 'save', 'status']);
  assert.equal(h.persisted().rig.baselineMeters, 8);
  assert.match(h.state.success.value, /已保存并应用/);
});

test('a paired raw extrinsics file imports both poses while preserving saved intrinsics', async () => {
  const h = await harness();
  const before = h.persisted();
  await h.state.importConfig(h.event({ coordinate_unit: 'm', camera1: pose(2), camera2: pose(-2) }, 'stereo-extrinsics.json'));
  assert.equal(h.persisted().rig.baselineMeters, 4);
  assert.deepEqual(h.persisted().cameras, before.cameras);
  assert.equal(h.requests.filter(r => r.method === 'save').length, 1);
});

test('invalid files never persist or replace the displayed active config', async () => {
  const h = await harness();
  const before = h.persisted();
  await h.state.importCalibrationFile(h.event({ camera_to_board: { rotation_matrix: [[1]], translation: [1, 2] } }), 'camera1', 'extrinsic');
  assert.match(h.state.error.value, /无法导入外参/);
  await h.state.importConfig(h.event({ coordinate_unit: 'mm', camera1: pose(2), camera2: pose(-2) }));
  assert.match(h.state.error.value, /坐标单位必须为米/);
  assert.equal(h.requests.length, 0);
  assert.deepEqual(clone(h.state.config.value), before);
});

test('a saved but unapplied configuration is explicitly pending rather than claiming runtime success', async () => {
  const h = await harness();
  h.bridge.saveSpatialConfig = async config => ({ config: clone(config), applied: false, message: '配置已保存，摄像机服务启动后生效。' });
  await h.state.importConfig(h.event(h.persisted(), 'spatial-config.json'));
  assert.match(h.state.success.value, /服务启动后生效/);
  assert.doesNotMatch(h.state.success.value, /已保存并应用/);
});

test('manual JSON form editing remains a draft until the explicit save action', async () => {
  const h = await harness();
  const config = h.persisted();
  config.extrinsics.camera1.translationCameraInBoard = [5, 0, 0];
  config.extrinsics.camera2.translationCameraInBoard = [-5, 0, 0];
  h.state.configJson.value = JSON.stringify(config);
  h.state.jsonDirty.value = true;
  await h.state.applyJson();
  assert.deepEqual(h.requests.map(r => r.method), ['derive']);
  assert.equal(h.state.config.value.rig.baselineMeters, 10);
  assert.match(h.state.success.value, /保存后生效/);
  await h.state.save();
  assert.equal(h.persisted().rig.baselineMeters, 10);
});
