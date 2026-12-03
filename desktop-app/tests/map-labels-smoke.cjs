const { app, dialog } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const ts = require('typescript');
const root = path.resolve(__dirname, '../..');
const work = path.join(root, 'work/map-ui-20261125');
fs.mkdirSync(work, { recursive: true });
const profile = fs.mkdtempSync(path.join(work, 'headless-'));
process.env.YUNTONG_PROFILE_DIR = profile;
process.env.YUNTONG_DATA_DIR = path.join(profile, 'data');
process.env.YUNTONG_CAMERA_PROJECT_DIR = path.join(profile, 'no-camera-project');
process.env.YUNTONG_CAMERA_PYTHON = path.join(profile, 'no-python.exe');
const checks = [], errors = [];
let window, done = false;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const deadline = setTimeout(() => finish(new Error('Map labels smoke timed out')), 90000);
dialog.showErrorBox = (title, message) => finish(new Error(title + ': ' + message));
const evaluate = code => window.webContents.executeJavaScript(code, true);
async function waitFor(code, message) {
  const started = Date.now();
  while (Date.now() - started < 20000) { if (await evaluate(code)) return; await delay(50); }
  throw new Error(message);
}
function loadHelper(name) {
  const moduleValue = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync(path.join(root, 'frontend/src/lib', name + '.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  new Function('module', 'exports', code)(moduleValue, moduleValue.exports);
  return moduleValue.exports;
}
function finish(error) {
  if (done) return; done = true; clearTimeout(deadline);
  const report = { ok: !error, error: error?.message, profile, checks, errors, computerUseUsed: false };
  fs.writeFileSync(path.join(profile, 'validation.json'), JSON.stringify(report, null, 2));
  if (error) { console.error(error.stack || error); app.exit(1); }
  else { console.log(JSON.stringify(report, null, 2)); window.close(); }
}
app.on('browser-window-created', (_event, created) => {
  if (window) return; window = created; window.show = () => {};
  window.webContents.setBackgroundThrottling(false);
  window.webContents.on('console-message', event => { if (event.level === 'error') errors.push(event.message); });
  window.webContents.once('did-finish-load', () => run().catch(finish));
});
async function run() {
  const origin = new URL(window.webContents.getURL()).origin;
  const password = randomBytes(24).toString('hex');
  assert.equal(await evaluate(`fetch('/api/auth/setup',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'mapcheck',password:${JSON.stringify(password)}})}).then(r=>r.status)`), 201);
  await window.loadURL(origin + '/workbench');
  await waitFor(`Boolean(document.querySelector('[data-testid="campus-scene"]'))`, 'Map did not bind');
  const projection = loadHelper('campus-rooftop-preset').createRooftopProjection();
  const config = { registered: false, origin: { x: 0, y: 0, z: 0 }, yawDeg: 0, scale: 1,
    cameraPositions: {}, cameraDirections: {}, stereoProjection: projection };
  const baseline = 5.077667306501673;
  const frame = loadHelper('stereo-campus-frame').stereoCampusFrame(config, baseline);
  const world = { x: 200, y: 100, z: -150 };
  const delta = Object.fromEntries(['x','y','z'].map(axis => [axis, world[axis] - frame.origin[axis]]));
  const dot = axis => ['x','y','z'].reduce((sum, key) => sum + delta[key] * frame[axis][key], 0) / frame.scale;
  const target = { id: 'drone2', label: 'drone2', camera1Id: 'track-1', camera2Id: 'track-1', class: 'drone',
    x: dot('yAxis'), y: dot('zAxis'), z: dot('xAxis'), rangeMeters: 1,
    azimuthDeg: 2.7, elevationDeg: -1.8, trackingState: 'held', quality: 'calibrated',
    measurementAgeMs: 900, reprojectionErrorPx: 1, frameSkewMs: 10 };
  target.rangeMeters = Math.hypot(target.x, target.y, target.z);
  await evaluate(`(()=>{const pinia=document.querySelector('#app').__vue_app__.config.globalProperties.$pinia;
    window.camera=pinia._s.get('camera');window.camera.refreshStatus=async()=>{};
    pinia._s.get('monitor').sceneConfig=${JSON.stringify(config)};return true})()`);
  await delay(300);
  await evaluate(`window.camera.status={...window.camera.status,serviceState:'ready',detecting:true,
    cameras:Object.fromEntries(Object.entries(window.camera.status.cameras).map(([id,value])=>[id,{...value,state:'streaming',frameAvailable:true}])),
    spatial:{state:'ready',units:'m',message:'',cameras:{camera1:{x:${baseline/2},y:0,z:0},camera2:{x:${-baseline/2},y:0,z:0}},diagnostics:{calibrationReady:true,baselineMeters:${baseline}},targets:[${JSON.stringify(target)}]}};true`);
  await waitFor(`document.querySelector('[data-testid="campus-scene"]').dataset.ready==='true'&&document.querySelector('.scene-pin.target')`, 'Model or target did not finish loading');
  const state = await evaluate(`(()=>{
    const scene=document.querySelector('[data-testid="campus-scene"]');
    return {removed:document.querySelectorAll('.scene-status,.scene-scale-note,.scene-axis,.target-summary,[data-testid="map-spatial-readout"],[data-testid="spatial-readout"]').length,
      cameras:[...scene.querySelectorAll('.scene-pin.camera')].map(node=>node.innerText),
      target:scene.querySelector('.scene-pin.target').innerText, rays:scene.dataset.rangeRays};
  })()`);
  assert.equal(state.removed, 0);
  assert.equal(state.rays, '1');
  assert.ok(state.cameras.some(text => text.includes('Camera1') && text.includes('(0.0, 112.1, 0.0) m')));
  assert.ok(state.cameras.some(text => text.includes('Camera2') && text.includes('(0.0, -112.1, 0.0) m')));
  assert.match(state.target, /距地101\.1m/);
  assert.match(state.target, /方位\s*2\.7°\s*·\s*俯仰\s*-1\.8°/);
  assert.doesNotMatch(state.target, /保持|预测|定位中/);
  checks.push({ name: 'requested-panels-removed-and-camera-labels-use-original-frame', passed: true, ...state });
  await evaluate(`window.camera.status.spatial.targets[0].trackingState='predicted';true`);
  await delay(40);
  assert.doesNotMatch(await evaluate(`document.querySelector('.scene-pin.target').innerText`), /保持|预测/);
  checks.push({ name: 'target-status-slot-stays-empty-for-held-and-predicted', passed: true });
  await evaluate(`window.camera.status.detecting=false;true`);
  await waitFor(`document.querySelector('[data-testid="campus-scene"]').dataset.rangeRays==='0'`, 'Stopping left a target ray visible');
  assert.equal(await evaluate(`document.querySelectorAll('.scene-pin.target').length`), 0);
  assert.equal(await evaluate(`document.querySelectorAll('.scene-pin.camera').length`), 2);
  checks.push({ name: 'camera-points-and-labels-survive-detection-stop', passed: true });
  assert.deepEqual(errors, []);
  finish();
}
require('../desktop/product-main.cjs');
