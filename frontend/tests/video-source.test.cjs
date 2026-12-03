const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const vue = require('vue');
const pinia = require('pinia');
const { parse, compileScript } = require('@vue/compiler-sfc');
const { renderToString } = require('@vue/server-renderer');

const root = path.resolve(__dirname, '../..');
const clone = value => JSON.parse(JSON.stringify(value));
const live = () => ({ mode: 'live', state: 'live', positionSeconds: 0, videos: {}, error: '', generation: 'live-epoch' });
const video = (state = 'ready') => ({ mode: 'video', state, positionSeconds: 0, videos: { camera1: 'left.mp4', camera2: 'right.mp4' }, error: '', generation: 'video-epoch' });
function evaluate(source, globals, filename) {
  const output = ts.transpileModule(source.replace(/import\.meta\.env\.VITE_API_BASE/g, 'undefined'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(output, { module, exports: module.exports, URL, ...globals }, { filename });
  return module.exports;
}
function cameraHarness() {
  const requests = [], bridge = {};
  pinia.setActivePinia(pinia.createPinia());
  const file = 'frontend/src/stores/camera.ts';
  const { useCameraStore } = evaluate(fs.readFileSync(path.join(root, file), 'utf8'), {
    require: name => name === 'pinia' ? pinia : name === '@/api/camera-bridge' ? { cameraBridge: bridge } : require(name),
    setTimeout: () => 0,
  }, file);
  const camera = useCameraStore();
  camera.$patch({ status: clone(camera.status) });
  let runtime = { ...clone(camera.status), source: live(), serviceState: 'ready' };
  bridge.getStatus = async () => clone(runtime);
  bridge.setVideoSource = async input => { requests.push(clone(input)); runtime = { ...runtime, source: input.mode === 'video' ? video() : live(), detecting: false }; return { source: clone(runtime.source), applied: true }; };
  bridge.startDetection = async () => { requests.push('start'); runtime = { ...runtime, detecting: true, source: { ...runtime.source, state: 'playing' }, engineState: 'ready' }; return clone(runtime); };
  bridge.stopDetection = async () => { requests.push('stop'); runtime = { ...runtime, detecting: false, source: { ...runtime.source, state: 'paused' } }; return clone(runtime); };
  return { camera, bridge, requests, get runtime() { return runtime; }, set runtime(value) { runtime = value; } };
}
async function componentHarness(filename, dependencies, props, native = {}) {
  const { descriptor } = parse(fs.readFileSync(path.join(root, filename), 'utf8'), { filename });
  const compiled = compileScript(descriptor, { id: 'video-source-test' });
  const component = evaluate(compiled.content, { require: name => dependencies[name] || require(name), window: native }, filename).default;
  let state;
  const emitted = [];
  await renderToString(vue.createSSRApp({ setup() { state = component.setup(vue.reactive(props), { expose() {}, emit: (...args) => emitted.push(args) }); return () => null; } }));
  return { state, emitted };
}
async function deviceHarness() {
  const h = cameraHarness(), picked = [], monitor = { devices: [], loaded: true, refresh: async () => {} };
  let selection = null;
  const native = { yuntongDesktop: { selectVideo: async id => { picked.push(id); return selection; } } };
  const result = await componentHarness('frontend/src/components/MonitorDevices.vue', {
    '@/api/http': { http: {} }, '@/stores/camera': { useCameraStore: () => h.camera },
    '@/stores/monitor': { useMonitorStore: () => monitor }, '@/stores/auth': { useAuthStore: () => ({ can: () => true }) },
    '@/lib/dialog-focus': { useDialogFocus() {} },
  }, { open: true, hiddenIds: [] }, native);
  return { ...h, ...result, picked, choose: value => { selection = value; } };
}

test('video selection is explicit for each camera; cancellation and a missing second file never change the source', async () => {
  const h = await deviceHarness();
  await h.state.toggleVideoSource();
  assert.equal(h.state.videoImportOpen.value, true);
  assert.equal(h.requests.length, 0);
  h.choose({ name: 'left.mp4', path: 'E:\\videos\\left.mp4' });
  await h.state.selectVideo('camera1');
  h.choose(null);
  await h.state.selectVideo('camera2');
  await h.state.applyVideos();
  assert.deepEqual(h.picked, ['camera1', 'camera2']);
  assert.equal(h.state.videoFiles.value.camera1.name, 'left.mp4');
  assert.equal(h.state.videoFiles.value.camera2, null);
  assert.equal(h.requests.length, 0);
  assert.equal(h.camera.status.source.mode, 'live');
});

test('confirmed input uses both mapped paths, allows a stopped video to start, and the same button returns to live', async () => {
  const h = await deviceHarness();
  await h.state.toggleVideoSource();
  for (const [id, name] of [['camera1', 'left.mp4'], ['camera2', 'right.mp4']]) {
    h.choose({ name, path: 'E:\\videos\\' + name });
    await h.state.selectVideo(id);
  }
  await h.state.applyVideos();
  assert.deepEqual(h.requests[0], { mode: 'video', videos: { camera1: 'E:\\videos\\left.mp4', camera2: 'E:\\videos\\right.mp4' } });
  assert.equal(h.camera.status.detecting, false);
  assert.equal(h.state.videoImportOpen.value, false);
  assert.equal(h.state.canStart.value, true, 'ready files must not require live streaming frames');
  await h.camera.toggleDetection();
  assert.equal(h.camera.status.source.state, 'playing');
  await h.camera.toggleDetection();
  assert.equal(h.camera.status.source.state, 'paused');
  assert.equal(h.state.canStart.value, true);
  await h.state.toggleVideoSource();
  assert.deepEqual(h.requests.at(-1), { mode: 'live' });
  assert.equal(h.camera.status.source.mode, 'live');
  assert.equal(h.camera.status.detecting, false);
  assert.equal(h.camera.sourceEpoch, 2);
  assert.deepEqual(h.emitted.map(e => clone(e)), [['updated', 'camera1'], ['updated', 'camera2'], ['updated', 'camera1'], ['updated', 'camera2']]);
});

test('a rejected switch retains the old source, selected files and targets without claiming success', async () => {
  const h = await deviceHarness();
  h.state.videoImportOpen.value = true;
  h.state.videoFiles.value = { camera1: { path: 'E:\\left.mp4', name: 'left.mp4' }, camera2: { path: 'E:\\broken.mp4', name: 'broken.mp4' } };
  h.bridge.setVideoSource = async () => { throw new Error('Camera2 视频无法解码'); };
  await h.state.applyVideos();
  assert.equal(h.camera.status.source.mode, 'live');
  assert.equal(h.state.videoImportOpen.value, true);
  assert.match(h.state.error.value, /无法解码/);
  assert.equal(h.camera.sourceBusy, false);
  assert.equal(h.camera.sourceEpoch, 0);
  assert.equal(h.camera.toasts.some(t => t.tone === 'success'), false);
});

test('source changes clear measured targets and discard status polls that began before the switch', async () => {
  const h = cameraHarness();
  h.camera.status.spatial.targets = [{ id: 'old-target' }];
  h.camera.status.cameras.camera1.objects = [{ id: 'old-box' }];
  let finishPoll;
  const old = clone(h.camera.status);
  h.bridge.getStatus = () => new Promise(resolve => { finishPoll = resolve; });
  const poll = h.camera.refreshStatus();
  h.bridge.getStatus = async () => clone(h.runtime);
  await h.camera.setVideoSource({ mode: 'video', videos: { camera1: 'E:\\left.mp4', camera2: 'E:\\right.mp4' } });
  finishPoll(old);
  await poll;
  assert.equal(h.camera.status.source.mode, 'video');
  assert.equal(h.camera.status.spatial.targets.length, 0);
  assert.equal(h.camera.status.cameras.camera1.objects.length, 0);
});

test('switching busy state prevents duplicate switches and detection commands', async () => {
  const h = cameraHarness();
  let finish;
  h.bridge.setVideoSource = () => new Promise(resolve => { finish = resolve; });
  const switching = h.camera.setVideoSource({ mode: 'video', videos: { camera1: 'E:\\left.mp4', camera2: 'E:\\right.mp4' } });
  await h.camera.toggleDetection();
  await h.camera.setVideoSource({ mode: 'live' });
  assert.equal(h.camera.sourceBusy, true);
  assert.equal(h.requests.length, 0);
  h.runtime = { ...h.runtime, source: video() };
  finish({ source: video(), applied: true });
  await switching;
  assert.equal(h.camera.sourceBusy, false);
});

test('ready, paused and ended videos preserve their poster without being treated as disconnected live cameras', async () => {
  const props = vue.reactive({ device: { id: 'camera1', code: 'Camera1', label: 'Camera1', host: '192.0.2.1', runtime: { state: 'streaming' } }, source: video(), selected: false, canSnapshot: true, canConfigure: true });
  const { state } = await componentHarness('frontend/src/components/LiveCameraTile.vue', {}, props);
  state.hasFrame.value = true;
  state.now.value = 10000;
  state.lastAt.value = 1;
  state.paused.value = true;
  for (const status of ['ready', 'paused', 'ended']) {
    props.source = video(status);
    assert.equal(state.hasFreshFrame.value, true);
  }
  props.source = video('playing');
  assert.equal(state.hasFreshFrame.value, false, 'an actually stalled playing video must still age out');
  props.source = live();
  assert.equal(state.hasFreshFrame.value, false, 'live freshness rules remain in place');
});

test('video source API uses metadata-only authenticated local requests', async () => {
  const requests = [];
  const http = { get: async route => { requests.push(['GET', route]); return { data: { source: live() } }; }, put: async (...args) => { requests.push(['PUT', ...args]); return { data: { source: video(), applied: true } }; } };
  const { cameraBridge } = evaluate(fs.readFileSync(path.join(root, 'frontend/src/api/camera-bridge.ts'), 'utf8'), { require: () => ({ http }) }, 'camera-bridge.ts');
  await cameraBridge.getVideoSource();
  const input = { mode: 'video', videos: { camera1: 'E:\\left.mp4', camera2: 'E:\\right.mp4' } };
  await cameraBridge.setVideoSource(input);
  assert.deepEqual(clone(requests), [['GET', '/monitor/video-source'], ['PUT', '/monitor/video-source', input, { timeout: 45000 }]]);
});

test('a single visible stereo video still uses the paused-poster pair API while a single live camera does not', () => {
  const source = fs.readFileSync(path.join(root, 'frontend/src/views/DualCameraView.vue'), 'utf8');
  const definition = source.match(/^const paired=computed\(.*\);$/m)?.[0];
  assert.ok(definition, 'Production preview pairing rule is available');
  const visibleDevices = vue.ref([{ id: 'camera1' }]);
  const camera = vue.reactive({ status: { source: video('paused'), cameras: {
    camera1: { state: 'streaming', frameAvailable: true }, camera2: { state: 'streaming', frameAvailable: true },
  } } });
  const paired = vm.runInNewContext(definition + '\npaired;', { computed: vue.computed, visibleDevices, camera });
  assert.equal(paired.value, true, 'Camera1 alone needs the pair endpoint to retrieve an old static poster');
  visibleDevices.value = [{ id: 'camera2' }];
  assert.equal(paired.value, true, 'Camera2 alone also needs the poster-aware pair endpoint');
  visibleDevices.value = [{ id: 'camera3' }];
  assert.equal(paired.value, false, 'Unrelated cameras must retain their own preview path');
  visibleDevices.value = [{ id: 'camera1' }];
  camera.status.cameras.camera2.frameAvailable = false;
  assert.equal(paired.value, false, 'Missing stereo frames cannot form a preview pair');
  camera.status.cameras.camera2.frameAvailable = true;
  camera.status.source = live();
  assert.equal(paired.value, false, 'A single live slot retains the original single-camera endpoint');
  visibleDevices.value = [{ id: 'camera1' }, { id: 'camera2' }];
  assert.equal(paired.value, true, 'Two live slots retain synchronized pair preview');
});
