const { app, dialog } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { randomBytes } = require('node:crypto');
const assert = require('node:assert/strict');

// Exercise the production UI, Express routes and Python sidecar together while
// isolating every persisted value and preventing connections to real cameras.
const root = path.resolve(__dirname, '../..');
const work = path.join(root, 'work');
fs.mkdirSync(work, { recursive: true });
const profile = fs.mkdtempSync(path.join(work, 'calibration-import-'));
const dataDirectory = path.join(profile, 'data');
Object.assign(process.env, {
  YUNTONG_PROFILE_DIR: profile,
  YUNTONG_DATA_DIR: dataDirectory,
  YUNTONG_ROOT: path.join(root, 'desktop-app'),
  YUNTONG_CAMERA_PROJECT_DIR: path.join(root, 'camera-rtsp-low-latency'),
  YUNTONG_CAMERA_PYTHON: path.join(root, 'python-gpu/.venv/Scripts/python.exe'),
  YUNTONG_CALIBRATION_PYTHON: path.join(root, 'python-gpu/.venv/Scripts/python.exe'),
  YUNTONG_DRONE_MODEL: path.join(root, 'desktop-app/models/drone.onnx'),
  YUNTONG_TENSORRT_CACHE: path.join(dataDirectory, 'tensorrt'),
  CAMERA1_IP: '127.0.0.1', CAMERA2_IP: '127.0.0.1',
  CAMERA1_RTSP_PORT: '9', CAMERA2_RTSP_PORT: '9',
  CAMERA1_PASSWORD: 'isolated-test-only', CAMERA2_PASSWORD: 'isolated-test-only',
  CAMERA1_OUTPUT_DIR: path.join(profile, 'camera1'), CAMERA2_OUTPUT_DIR: path.join(profile, 'camera2'),
});
const checks = [], errors = [];
let window, finished = false;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const sidecar = () => import(pathToFileURL(path.join(root, 'backend/src/sidecar/client.mjs')).href);
const deadline = setTimeout(() => void fail(new Error('Calibration import smoke timed out')), 120000);
dialog.showErrorBox = (title, message) => void fail(new Error(title + ': ' + message));
async function fail(error) {
  if (finished) return;
  finished = true;
  clearTimeout(deadline);
  console.error(error.stack || error);
  fs.writeFileSync(path.join(profile, 'validation.json'), JSON.stringify({ ok: false, profile, error: error.message, checks, errors }, null, 2));
  try { await (await sidecar()).stopCameraBridge(); } catch {}
  app.exit(1);
}
const clone = value => JSON.parse(JSON.stringify(value));
const near = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 1e-8, `${message}: ${actual} != ${expected}`);
async function evaluate(code) { return window.webContents.executeJavaScript(code, true); }
async function waitFor(code, message, timeout = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await evaluate(code)) return;
    await delay(80);
  }
  throw new Error(message);
}
async function api(url) {
  return evaluate(`fetch(${JSON.stringify(url)}).then(async response=>{const data=await response.json();if(!response.ok)throw new Error(data.error||('HTTP '+response.status));return data;})`);
}
async function upload(selector, value, name) {
  await evaluate(`(()=>{
    const input=document.querySelector(${JSON.stringify(selector)});
    if(!input||input.disabled)throw new Error('Calibration file input is unavailable: '+${JSON.stringify(selector)});
    const files=new DataTransfer();files.items.add(new File([${JSON.stringify(JSON.stringify(value))}],${JSON.stringify(name)},{type:'application/json'}));
    input.files=files.files;input.dispatchEvent(new Event('change',{bubbles:true}));return true;
  })()`);
}
async function appliedFeedback() {
  try {
    await waitFor(`Boolean(document.querySelector('.embedded-calibration .feedback.success')?.textContent.includes('已保存并应用'))`, 'Compiled import UI did not confirm real runtime application');
  } catch (error) {
    const detail = await evaluate(`({feedback:[...document.querySelectorAll('.embedded-calibration .feedback')].map(element=>element.textContent),responses:window.calibrationResponses})`);
    throw new Error(error.message + ': ' + JSON.stringify(detail));
  }
  assert.equal(await evaluate(`document.querySelector('.embedded-calibration .feedback.error')?.textContent||''`), '');
}
async function assertRuntime(expected, label) {
  const saved = await api('/api/spatial/config');
  assert.equal(path.resolve(saved.configPath), path.join(dataDirectory, 'spatial-config.json'));
  assert.match(saved.configurationId, /^[0-9a-f]{64}$/);
  near(saved.config.rig.baselineMeters, expected, label + ' saved baseline');
  const current = await (await sidecar()).requestCameraBridge('/v1/spatial/config', { ensureStarted: false });
  near(current.data.config.rig.baselineMeters, expected, label + ' actual Python baseline');
  const status = await api('/api/status');
  assert.equal(status.serviceState, 'ready');
  assert.equal(status.detecting, false);
  assert.notEqual(status.engineState, 'ready', 'The test must not load the inference engine');
  near(status.spatial.diagnostics.baselineMeters, expected, label + ' status baseline');
  assert.deepEqual(JSON.parse(fs.readFileSync(saved.configPath, 'utf8')), saved.config);
  return saved;
}
app.on('browser-window-created', (_event, created) => {
  if (window) return;
  window = created;
  window.show = () => {};
  window.webContents.setBackgroundThrottling(false);
  window.webContents.on('console-message', event => { if (event.level === 'error') errors.push(event.message); });
  window.webContents.once('did-finish-load', () => void run().catch(fail));
});
async function run() {
  const origin = new URL(window.webContents.getURL()).origin;
  const password = randomBytes(24).toString('hex');
  assert.equal(await evaluate(`fetch('/api/auth/setup',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'calibrationcheck',password:${JSON.stringify(password)}})}).then(response=>response.status)`), 201);
  await window.loadURL(origin + '/workbench');
  await waitFor(`Boolean([...document.querySelectorAll('button')].find(button=>button.textContent.trim()==='设备'))`, 'Compiled workbench did not load');
  await evaluate(`[...document.querySelectorAll('button')].find(button=>button.textContent.trim()==='设备').click();true`);
  await waitFor(`Boolean([...document.querySelectorAll('.monitor-service button')].find(button=>button.textContent.includes('模型坐标配准')))`, 'Device controls did not open');
  await evaluate(`[...document.querySelectorAll('.monitor-service button')].find(button=>button.textContent.includes('模型坐标配准')).click();true`);
  await waitFor(`Boolean(document.querySelector('nav[aria-label="配准设置"]'))`, 'Scene registration did not open');
  await evaluate(`[...document.querySelectorAll('nav[aria-label="配准设置"] button')].find(button=>button.textContent.trim()==='双目相机标定').click();true`);
  await waitFor(`Boolean(document.querySelector('#calibration-file')&&document.querySelector('#config-json'))`, 'Compiled stereo calibration form did not load');
  await waitFor(`fetch('/api/status').then(response=>response.json()).then(status=>status.serviceState==='ready')`, 'Actual Python camera bridge did not become ready', 30000);
  const initial = await api('/api/spatial/config');
  await evaluate(`(()=>{
    window.calibrationResponses=[];const send=XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send=function(...args){this.addEventListener('loadend',()=>{if(this.responseURL.includes('/api/spatial/config')){let data;try{data=JSON.parse(this.responseText)}catch{}window.calibrationResponses.push({status:this.status,applied:data?.applied,message:data?.message,error:data?.error,configurationId:data?.configurationId});}});return send.apply(this,args);};return true;
  })()`);
  const initialBaseline = initial.config.rig.baselineMeters;
  const input = clone(initial.config);
  for (const id of ['camera1', 'camera2']) input.extrinsics[id].translationCameraInBoard = input.extrinsics[id].translationCameraInBoard.map(value => value * 1.1);
  input.quality.maxFrameSkewMs = 25;
  await evaluate(`document.querySelector('.calibration-json').open=true;true`);
  await upload('#calibration-file', input, 'complete-spatial-config.json');
  await appliedFeedback();
  const complete = await assertRuntime(initialBaseline * 1.1, 'complete file import');
  assert.notEqual(complete.configurationId, initial.configurationId);
  assert.equal(complete.config.quality.maxFrameSkewMs, 25);
  assert.deepEqual(complete.config.cameras, initial.config.cameras);
  checks.push({ name: 'complete-file-import-persists-and-hot-applies-without-save-click', passed: true, configPath: complete.configPath, configurationId: complete.configurationId, baselineMeters: complete.config.rig.baselineMeters });

  const paired = clone(initial.config);
  for (const id of ['camera1', 'camera2']) paired.extrinsics[id].translationCameraInBoard = paired.extrinsics[id].translationCameraInBoard.map(value => value * 1.3);
  const raw = id => ({ coordinate_unit: 'm', camera_to_board: { rotation_matrix: paired.extrinsics[id].rotationCameraToBoard, camera_position_in_board: paired.extrinsics[id].translationCameraInBoard } });
  await upload('.calibration-file-grid label:nth-child(3) input', raw('camera1'), 'C1-extrinsics.json');
  await waitFor(`document.querySelector('.embedded-calibration')?.textContent.includes('当前运行外参未改变')`, 'First extrinsic did not clearly remain pending');
  const pending = await assertRuntime(complete.config.rig.baselineMeters, 'first single-camera file');
  assert.equal(pending.configurationId, complete.configurationId);
  checks.push({ name: 'first-single-camera-file-does-not-mix-with-old-other-camera-pose', passed: true });
  await upload('.calibration-file-grid label:nth-child(4) input', raw('camera2'), 'C2-extrinsics.json');
  await appliedFeedback();
  const second = await assertRuntime(initialBaseline * 1.3, 'second single-camera file');
  assert.notEqual(second.configurationId, complete.configurationId);
  assert.equal(second.config.extrinsics.camera1.source, 'C1-extrinsics.json');
  assert.equal(second.config.extrinsics.camera2.source, 'C2-extrinsics.json');
  assert.deepEqual(second.config.cameras, initial.config.cameras);
  checks.push({ name: 'second-single-camera-file-automatically-hot-applies-both-new-poses', passed: true, configurationId: second.configurationId, baselineMeters: second.config.rig.baselineMeters });

  await (await sidecar()).restartCameraBridge();
  const restarted = await assertRuntime(second.config.rig.baselineMeters, 'Python bridge restart');
  assert.equal(restarted.configurationId, second.configurationId);
  checks.push({ name: 'restarted-real-python-bridge-loads-the-same-persisted-config', passed: true });
  const report = { ok: true, productionMain: 'desktop/product-main.cjs', renderer: 'frontend/dist', profile, isolatedDataDirectory: dataDirectory, realPythonBridge: true, inferenceStarted: false, realCameraConnections: false, checks, errors };
  fs.writeFileSync(path.join(profile, 'validation.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  finished = true;
  clearTimeout(deadline);
  window.close();
}
require('../desktop/product-main.cjs');
