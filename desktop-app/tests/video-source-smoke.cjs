const { app, dialog, nativeImage } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');

// This exercises the real product entry, compiled Vue DOM and sandboxed preload.
// Only video/status/preview HTTP responses and the OS picker result are mocked;
// decoding, model inference and physical camera connections are not claimed here.
const root = path.resolve(__dirname, '../..');
const work = path.join(root, 'work/video-source-20261126');
fs.mkdirSync(work, { recursive: true });
const profile = fs.mkdtempSync(path.join(work, 'headless-'));
const videos = { camera1: path.join(profile, 'Camera1-left.mp4'), camera2: path.join(profile, 'Camera2-right.mp4') };
for (const filename of Object.values(videos)) fs.writeFileSync(filename, 'native-picker-test-fixture');
Object.assign(process.env, {
  YUNTONG_PROFILE_DIR: profile, YUNTONG_DATA_DIR: path.join(profile, 'data'),
  YUNTONG_CAMERA_PROJECT_DIR: path.join(profile, 'no-camera-project'),
  YUNTONG_CAMERA_PYTHON: path.join(profile, 'no-python.exe'),
});
const checks = [], requests = [], pickerCalls = [], errors = [];
const previews = { pairRequests: 0, singleRequests: 0, videoPostersServed: 0 };
const poster = nativeImage.createFromBitmap(Buffer.alloc(32 * 18 * 4, 255), { width: 32, height: 18 }).toJPEG(85);
let window, done = false, pickerStep = 0, generation = 1;
let source = { mode: 'live', state: 'live', positionSeconds: 0, videos: {}, error: '', generation: 'mock-live-1' };
let detecting = false;
const deadline = setTimeout(() => finish(new Error('Video source DOM smoke timed out')), 90000);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const evaluate = code => window.webContents.executeJavaScript(code, true);
const cameraState = id => ({ id, label: id === 'camera1' ? 'Camera1' : 'Camera2', state: 'streaming', error: '',
  width: 1920, height: 1080, decodeFps: 25, framesDecoded: 1, reconnects: 0, sequence: 1,
  frameAvailable: true, recordingState: 'idle',
  detectionCount: 0, detectionAgeMs: null, previewFps: 25, detectionFps: 12.5, latency: 0, objects: [] });
const status = () => ({ serviceState: 'ready', error: '', recording: false, detecting, inferenceProvider: 'test-mock',
  precision: 'test-mock', previewProcessor: 'test-mock', engineState: 'ready', source,
  matchingDiagnostics: {}, spatial: { state: 'no_targets', units: 'm', cameras: {}, targets: [], diagnostics: {}, message: '' },
  cameras: { camera1: cameraState('camera1'), camera2: cameraState('camera2') } });
const devices = () => ['camera1', 'camera2'].map((id, i) => ({ id, code: 'Camera' + (i + 1), label: 'Camera' + (i + 1), host: '192.0.2.' + (i + 1),
  port: 554, username: 'test', channel: 1, stream: 'main', passwordConfigured: true, isStereo: true, runtime: cameraState(id) }));
async function waitFor(code, message) {
  const began = Date.now();
  while (Date.now() - began < 20000) { if (await evaluate(code)) return; await delay(50); }
  throw new Error(message);
}
function finish(error) {
  if (done) return;
  done = true; clearTimeout(deadline);
  const report = { ok: !error, error: error?.message, profile, productionMain: 'desktop/product-main.cjs', renderer: 'frontend/dist',
    realDom: true, realPreload: true, realAuthBackend: true, mockedVideoHttp: true, mockedNativePickerResults: true,
    realVideoDecode: false, inferenceStarted: false, realCameraConnections: false, computerUseUsed: false,
    syntheticPreviewPosters: true, checks, requests, pickerCalls, previews, errors };
  fs.writeFileSync(path.join(profile, 'validation.json'), JSON.stringify(report, null, 2));
  if (error) { console.error(error.stack || error); app.exit(1); }
  else { console.log(JSON.stringify(report, null, 2)); window.close(); }
}
dialog.showErrorBox = (title, message) => finish(new Error(title + ': ' + message));
dialog.showOpenDialog = async (owner, options) => {
  assert.equal(owner, window);
  const cameraId = options.title.includes('Camera1') ? 'camera1' : 'camera2';
  pickerCalls.push({ cameraId, title: options.title, properties: options.properties });
  pickerStep++;
  if (pickerStep === 1) return { canceled: true, filePaths: [] };
  return { canceled: false, filePaths: [videos[cameraId]] };
};
async function mockHttp(params) {
  const url = new URL(params.request.url), route = url.pathname;
  const method = params.request.method;
  let payload = null;
  if (params.request.postData) payload = JSON.parse(params.request.postData);
  let response;
  if (route === '/api/status') response = status();
  else if (route === '/api/monitor/devices') response = { devices: devices() };
  else if (route === '/api/monitor/video-source') {
    if (method === 'PUT') {
      requests.push({ route, method, payload });
      detecting = false;
      generation++;
      source = payload.mode === 'video'
        ? { mode: 'video', state: 'ready', positionSeconds: 0, videos: Object.fromEntries(Object.entries(payload.videos).map(([id, filename]) => [id, path.basename(filename)])), error: '', generation: 'mock-video-' + generation }
        : { mode: 'live', state: 'live', positionSeconds: 0, videos: {}, error: '', generation: 'mock-live-' + generation };
      response = { source, applied: true };
    } else response = { source };
  } else if (route === '/api/detection/start' || route === '/api/detection/stop') {
    requests.push({ route, method });
    detecting = route.endsWith('/start');
    if (source.mode === 'video') source = { ...source, state: detecting ? 'playing' : 'paused' };
    response = status();
  }
  if (route === '/api/cameras/preview-pair') {
    previews.pairRequests++;
    if (source.mode === 'video' && !Number(url.searchParams.get('afterCamera1Sequence')) && !Number(url.searchParams.get('afterCamera2Sequence'))) {
      previews.videoPostersServed++;
      await window.webContents.debugger.sendCommand('Fetch.fulfillRequest', { requestId: params.requestId, responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'application/octet-stream' }, { name: 'Cache-Control', value: 'no-store' },
          { name: 'X-Camera1-Sequence', value: '1' }, { name: 'X-Camera2-Sequence', value: '1' },
          { name: 'X-Camera1-Length', value: String(poster.length) }, { name: 'X-Preview-Epoch', value: generation.toString(16).padStart(32, '0') }],
        body: Buffer.concat([poster, poster]).toString('base64') });
      return;
    }
  } else if (/^\/api\/monitor\/cameras\/camera[12]\/frame\.jpg$/.test(route)) previews.singleRequests++;
  if (response === undefined) {
    await window.webContents.debugger.sendCommand('Fetch.fulfillRequest', { requestId: params.requestId, responseCode: 204, responseHeaders: [{ name: 'Cache-Control', value: 'no-store' }] });
  } else {
    await window.webContents.debugger.sendCommand('Fetch.fulfillRequest', { requestId: params.requestId, responseCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'application/json' }, { name: 'Cache-Control', value: 'no-store' }],
      body: Buffer.from(JSON.stringify(response)).toString('base64') });
  }
}
app.on('browser-window-created', (_event, created) => {
  if (window) return;
  window = created;
  window.show = () => {};
  window.webContents.setBackgroundThrottling(false);
  window.webContents.on('console-message', event => { if (event.level === 'error') errors.push(event.message); });
  window.webContents.debugger.attach('1.3');
  window.webContents.debugger.on('message', (_event, method, params) => { if (method === 'Fetch.requestPaused') void mockHttp(params).catch(finish); });
  void window.webContents.debugger.sendCommand('Fetch.enable', { patterns: [
    { urlPattern: '*/api/status' }, { urlPattern: '*/api/monitor/devices' }, { urlPattern: '*/api/monitor/video-source' },
    { urlPattern: '*/api/detection/*' }, { urlPattern: '*/api/monitor/cameras/*' }, { urlPattern: '*/api/cameras/*' },
  ] }).catch(finish);
  window.webContents.once('did-finish-load', () => run().catch(finish));
});
const action = text => `[...document.querySelectorAll('.monitor-service-actions>button')].find(button=>button.textContent.trim()===${JSON.stringify(text)})`;
async function click(code) { await evaluate(`(()=>{const button=${code};if(!button||button.disabled)throw new Error('Expected an enabled button: '+${JSON.stringify(code)});button.click();return true})()`); }
async function run() {
  const origin = new URL(window.webContents.getURL()).origin;
  const password = randomBytes(24).toString('hex');
  assert.equal(await evaluate(`fetch('/api/auth/setup',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'videosmoke',password:${JSON.stringify(password)}})}).then(response=>response.status)`), 201);
  await window.loadURL(origin + '/workbench');
  await waitFor(`Boolean([...document.querySelectorAll('button')].find(button=>button.textContent.trim()==='设备'))`, 'Compiled workbench did not load');
  assert.equal(await evaluate(`typeof window.yuntongDesktop.selectVideo`), 'function');
  await click(`[...document.querySelectorAll('button')].find(button=>button.textContent.trim()==='设备')`);
  await waitFor(`document.querySelectorAll('.monitor-service-actions>button').length===3`, 'Three device actions did not render');
  const actions = await evaluate(`[...document.querySelectorAll('.monitor-service-actions>button')].map(button=>button.textContent.trim())`);
  assert.deepEqual(actions, ['接入视频', '开始监测', '模型坐标配准']);
  checks.push({ name: 'compiled-device-dialog-places-video-input-before-original-two-actions', passed: true, actions });
  await click(action('接入视频'));
  await waitFor(`document.querySelectorAll('.video-import-row').length===2`, 'Per-camera file selector did not open');
  await click(`document.querySelector('[aria-label="选择 Camera1 视频"]')`);
  await waitFor(`!document.querySelector('[aria-label="选择 Camera1 视频"]').disabled`, 'Cancelled native picker did not release the busy state');
  assert.equal(await evaluate(`document.querySelector('.video-import-row span').textContent.trim()`), '未选择视频');
  assert.equal(requests.length, 0);
  checks.push({ name: 'real-preload-native-picker-cancellation-does-not-switch-source', passed: true });
  await click(`document.querySelector('[aria-label="选择 Camera1 视频"]')`);
  await waitFor(`document.querySelector('.video-import-row span').textContent.includes('Camera1-left.mp4')`, 'Camera1 file name did not render');
  await click(`document.querySelector('[aria-label="选择 Camera2 视频"]')`);
  await waitFor(`document.querySelectorAll('.video-import-row span')[1].textContent.includes('Camera2-right.mp4')`, 'Camera2 file name did not render');
  assert.equal(requests.length, 0, 'Choosing files alone must not change the active input');
  await click(`[...document.querySelectorAll('.video-import button')].find(button=>button.textContent.trim()==='确认接入')`);
  await waitFor(`document.querySelector('.video-source-info')&&${action('开始监测')}&&!${action('开始监测')}.disabled`, 'Video source did not become ready for monitoring');
  assert.deepEqual(requests[0], { route: '/api/monitor/video-source', method: 'PUT', payload: { mode: 'video', videos } });
  assert.deepEqual(pickerCalls.map(call => call.cameraId), ['camera1', 'camera1', 'camera2']);
  checks.push({ name: 'native-camera-selections-map-to-the-actual-local-api-payload-after-confirmation', passed: true });
  await click(action('开始监测'));
  await waitFor(`Boolean(${action('停止监测')})`, 'Start monitoring did not change the actual DOM to a stop control');
  assert.equal(source.state, 'playing');
  assert.equal(requests.at(-1).route, '/api/detection/start');
  await click(action('停止监测'));
  await waitFor(`Boolean(${action('开始监测')})`, 'Stop monitoring did not return the actual DOM to a start control');
  assert.equal(source.state, 'paused');
  assert.equal(requests.at(-1).route, '/api/detection/stop');
  checks.push({ name: 'compiled-controls-use-shared-start-and-stop-detection-contract-for-video-playback', passed: true });
  await waitFor(`document.querySelectorAll('.live-tile .tile-unavailable').length===0`, 'Synthetic pair API posters did not render');
  await delay(5200);
  assert.equal(await evaluate(`document.querySelectorAll('.stale-frame').length`), 0);
  const states = await evaluate(`[...document.querySelectorAll('.live-tile .tile-state')].map(element=>({text:element.textContent.trim(),label:element.getAttribute('aria-label')}))`);
  assert.ok(states.every(state=>state.text===''&&state.label==='视频状态'));
  checks.push({ name: 'paused-video-posters-remain-visible-after-live-frame-expiry-without-reconnect-mask', passed: true, states });
  await evaluate(`(()=>{const tiles=[],seen=new Set();function visit(node){if(!node||typeof node!=='object'||seen.has(node))return;seen.add(node);if(node.component){if(node.component.exposed?.clearFrame)tiles.push(node.component);visit(node.component.subTree)}if(Array.isArray(node.children))node.children.forEach(visit);visit(node.ssContent);visit(node.ssFallback)}visit(document.querySelector('#app')._vnode);if(tiles.length!==2)throw new Error('Expected two real video tile instances');tiles.forEach(tile=>tile.exposed.clearFrame());return true})()`);
  const beforeSingle = { ...previews };
  await click(`document.querySelector('[aria-label="关闭设备窗口"]')`);
  await click(`[...document.querySelectorAll('[aria-label="视频分屏"] button')].find(button=>button.textContent.trim()==='单屏')`);
  await waitFor(`document.querySelectorAll('.live-tile').length===1&&document.querySelectorAll('.live-tile .tile-unavailable').length===0`, 'Single-screen paused video did not fetch and display its poster');
  assert.ok(previews.pairRequests > beforeSingle.pairRequests);
  assert.ok(previews.videoPostersServed > beforeSingle.videoPostersServed);
  assert.equal(previews.singleRequests, beforeSingle.singleRequests, 'Single-screen file replay fell back to the live endpoint that rejects old posters');
  checks.push({ name: 'single-screen-paused-video-refetches-poster-over-pair-api-after-five-seconds', passed: true });
  await click(`[...document.querySelectorAll('button')].find(button=>button.textContent.trim()==='设备')`);
  await waitFor(`Boolean(${action('接入视频')})`, 'Device actions did not reopen');
  await click(action('接入视频'));
  await waitFor(`!document.querySelector('.video-source-info')&&${action('接入视频')}.getAttribute('aria-pressed')==='false'`, 'Same input action did not return to live preview');
  assert.deepEqual(requests.at(-1), { route: '/api/monitor/video-source', method: 'PUT', payload: { mode: 'live' } });
  assert.equal(detecting, false);
  assert.equal(await evaluate(`document.querySelectorAll('.live-tile .tile-unavailable').length`), 1, 'Source change did not clear video poster frames');
  checks.push({ name: 'same-video-input-action-restores-live-source-and-clears-old-posters', passed: true });
  assert.deepEqual(errors, []);
  finish();
}
require('../desktop/product-main.cjs');
