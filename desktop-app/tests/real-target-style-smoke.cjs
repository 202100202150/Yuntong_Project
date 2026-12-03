const { app, dialog } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { createRequire } = require('node:module');
const ts = require('typescript');

// Run the production Vue renderer and GLB in a hidden, isolated desktop window.
// No camera process, real profile, real video source or production data is used.
const root = path.resolve(__dirname, '../..');
const work = path.join(root, 'work/real-target-style-20261126');
fs.mkdirSync(work, { recursive: true });
const profile = fs.mkdtempSync(path.join(work, 'headless-'));
process.env.TEMP = profile;
process.env.TMP = profile;
process.env.YUNTONG_PROFILE_DIR = profile;
process.env.YUNTONG_DATA_DIR = path.join(profile, 'data');
process.env.YUNTONG_CAMERA_PROJECT_DIR = path.join(profile, 'no-camera-project');
process.env.YUNTONG_CAMERA_PYTHON = path.join(profile, 'no-python.exe');
const checks = [], errors = [], screenshots = [];
let window, done = false;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const deadline = setTimeout(() => finish(new Error('Real-target style smoke timed out')), 120000);
dialog.showErrorBox = (title, message) => finish(new Error(title + ': ' + message));
const evaluate = code => window.webContents.executeJavaScript(code, true);

function finish(error) {
  if (done) return;
  done = true;
  clearTimeout(deadline);
  const report = { ok: !error, error: error?.message, profile, checks, errors, screenshots,
    computerUseUsed: false, realCameraStarted: false };
  fs.writeFileSync(path.join(profile, 'validation.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  if (error) { console.error(error.stack || error); app.exit(1); }
  else window.close();
}

async function waitFor(code, message, timeout = 20000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await evaluate(code)) return;
    await delay(50);
  }
  throw new Error(message);
}

const helperRequire = createRequire(path.join(root, 'frontend/package.json'));
const helperCache = new Map();
function loadHelper(name) {
  if (helperCache.has(name)) return helperCache.get(name);
  const result = { exports: {} };
  helperCache.set(name, result.exports);
  const source = fs.readFileSync(path.join(root, 'frontend/src/lib', name + '.ts'), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText;
  new Function('module', 'exports', 'require', code)(result, result.exports,
    id => id.startsWith('./') ? loadHelper(id.slice(2)) : helperRequire(id));
  helperCache.set(name, result.exports);
  return result.exports;
}

async function capture(name) {
  const rect = await evaluate(`(()=>{const r=document.querySelector('.campus-scene>canvas').getBoundingClientRect();return {x:Math.round(r.x),y:Math.round(r.y),width:Math.round(r.width),height:Math.round(r.height)}})()`);
  // capturePage wakes the compositor/RAF for a hidden native window.
  await window.webContents.capturePage(rect);
  window.webContents.invalidate();
  await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
  const result = await window.webContents.capturePage(rect);
  if (name) {
    const filename = path.join(profile, name + '.png');
    fs.writeFileSync(filename, result.toPNG());
    screenshots.push(filename);
  }
  return result;
}

async function readScene() {
  return evaluate(`(()=>{
    const visited=new WeakSet();
    function find(vnode){
      if(!vnode||typeof vnode!=='object'||visited.has(vnode))return;
      visited.add(vnode);
      if(vnode.component?.exposed?.getTargetVisualState)return vnode.component.exposed;
      const nested=find(vnode.component?.subTree);if(nested)return nested;
      if(Array.isArray(vnode.children))for(const child of vnode.children){const found=find(child);if(found)return found;}
    }
    const scene=find(document.querySelector('#app')._vnode);
    if(!scene)throw new Error('CampusScene public state is unavailable');
    const node=document.querySelector('[data-testid="campus-scene"]');
    return {visuals:scene.getTargetVisualState(),spatial:scene.getSpatialViewState(),trails:scene.getTrailState(),
      modelLoaded:node.dataset.ready,visualCount:Number(node.dataset.targetVisuals),
      tags:[...node.querySelectorAll('.scene-pin.target')].map(tag=>{const title=tag.querySelector('.pin-title');const style=getComputedStyle(title);return {
        text:tag.innerText,held:tag.classList.contains('held'),background:style.backgroundColor,
        border:style.borderColor,color:style.color,transform:style.transform,
      }}),fakeLabels:[...node.querySelectorAll('.scene-pin')].filter(tag=>/AIR\\s*3\\s*S|模拟/i.test(tag.innerText)).map(tag=>tag.innerText)};
  })()`);
}

function nearVector(actual, expected, message) {
  assert.equal(actual.length, expected.length, message);
  assert.ok(Math.hypot(...actual.map((value, index) => value - expected[index])) < 1e-7,
    message + ': ' + JSON.stringify({ actual, expected }));
}

function assertNoTargets(state, message) {
  assert.deepEqual(state.visuals, [], message + ': lingering aircraft');
  assert.equal(state.visualCount, 0, message + ': visual count');
  assert.deepEqual(state.tags, [], message + ': lingering target label');
  assert.deepEqual(state.fakeLabels, [], message + ': simulation label');
  assert.equal(state.spatial.rays, 0, message + ': origin range ray');
}

function assertTarget(state, id, expected, background) {
  assert.equal(state.modelLoaded, 'true');
  assert.equal(state.visualCount, 1);
  assert.equal(state.visuals.length, 1);
  assert.equal(state.visuals[0].id, id);
  assert.equal(state.visuals[0].visible, true);
  nearVector(state.visuals[0].position, expected, 'Glyph moved away from original target transform');
  const marker = state.spatial.markers.find(marker => marker.kind === 'target' && marker.id === id);
  assert.ok(marker, 'Original target marker/reference is missing');
  nearVector(marker.position, expected, 'Original marker and glyph disagree');
  assert.equal(state.tags.length, 1);
  assert.match(state.tags[0].text, new RegExp('^' + id + '\\s*·'));
  assert.equal(state.tags[0].background, background);
  assert.equal(state.tags[0].border, background);
  assert.equal(state.tags[0].color, 'rgb(255, 255, 255)');
  assert.equal(state.tags[0].transform, 'matrix(0.75, 0, 0, 0.75, 0, 0)');
  assert.deepEqual(state.fakeLabels, []);
  assert.equal(state.spatial.rays, 0, 'Origin-to-target line must be absent');
}

function redPixelCount(image) {
  // Electron NativeImage bitmaps are BGRA.
  const pixels = image.toBitmap();
  let count = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    const b = pixels[i], g = pixels[i + 1], r = pixels[i + 2];
    if (r > 170 && g < 115 && b < 135 && r > g * 1.6) count++;
  }
  return count;
}

function newRedTintPixels(before, after) {
  assert.deepEqual(before.getSize(), after.getSize());
  const first = before.toBitmap(), second = after.toBitmap();
  let count = 0;
  for (let i = 0; i < second.length; i += 4) {
    const b = second[i], g = second[i + 1], r = second[i + 2];
    // Transparent rings can be dark against a rooftop; compare added red tint
    // with the identical idle model rather than requiring an opaque red pixel.
    if (r > first[i + 2] + 15 && r > g + 20 && r > b + 10) count++;
  }
  return count;
}

function verifyGlyphHelper() {
  const { createTargetDrone, TARGET_DRONE_SPAN_METERS } = loadHelper('target-drone');
  const glyph = createTargetDrone();
  assert.equal(glyph.object.name, 'target-drone');
  const aircraft = glyph.object.getObjectByName('black-quadcopter');
  assert.ok(aircraft, 'Black quadcopter geometry is missing');
  const black = [];
  aircraft.traverse(node => { if (node.isMesh) black.push(node.material.color.getHexString()); });
  assert.ok(black.length >= 15);
  assert.ok(black.every(color => ['101113', '292b30'].includes(color)));
  const ripples = glyph.object.children.filter(node => /^red-ripple-/.test(node.name));
  assert.equal(ripples.length, 3);
  assert.ok(ripples.every(group => group.children.every(mesh => mesh.material.color.getHexString() === 'ff2535')));
  nearVector(glyph.object.scale.toArray(), [3, 3, 3], 'Natural glyph scale must remain 3x');
  glyph.update({ x: 5, y: 7, z: -9 }, 0, 0.1, true, 10);
  assert.ok(Math.abs(glyph.object.scale.x * TARGET_DRONE_SPAN_METERS / 10 - 27) < 1e-8,
    'Minimum compensated glyph must be 3x its original 9px span');
  const before = ripples[0].scale.x;
  glyph.update({ x: 5, y: 7, z: -9 }, 0, 0.5, true, 10);
  assert.notEqual(ripples[0].scale.x, before, 'Red ripple is not animated');
  nearVector(glyph.object.position.toArray(), [5, 7, -9], 'Ripple animation changed target XYZ');
  glyph.dispose();
  checks.push({ name: 'black-quadcopter-and-animated-red-ripples-use-3x-glyph-scale', passed: true });
}

app.on('browser-window-created', (_event, created) => {
  if (window) return;
  window = created;
  window.show = () => {};
  window.webContents.setBackgroundThrottling(false);
  window.webContents.on('console-message', event => { if (event.level === 'error') errors.push(event.message); });
  window.webContents.once('did-finish-load', () => run().catch(finish));
});

async function run() {
  verifyGlyphHelper();
  const origin = new URL(window.webContents.getURL()).origin;
  const password = randomBytes(24).toString('hex');
  assert.equal(await evaluate(`fetch('/api/auth/setup',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'realtargetcheck',password:${JSON.stringify(password)}})}).then(r=>r.status)`), 201);
  await window.loadURL(origin + '/workbench?pane=scene');
  await waitFor(`document.querySelector('[data-testid="campus-scene"]')?.dataset.ready==='true'`, 'Real campus GLB did not load', 45000);
  await evaluate('document.fonts.ready.then(()=>true)');

  const projection = loadHelper('campus-rooftop-preset').createRooftopProjection();
  const config = { registered: false, origin: { x: 0, y: 0, z: 0 }, yawDeg: 0, scale: 1,
    cameraPositions: {}, cameraDirections: {}, stereoProjection: projection };
  const baseline = 5.077667306501673;
  const { stereoCampusFrame, projectStereoPoint } = loadHelper('stereo-campus-frame');
  const frame = stereoCampusFrame(config, baseline);
  const worldPoint = { x: 200, y: 100, z: -150 };
  const delta = Object.fromEntries(['x', 'y', 'z'].map(axis => [axis, worldPoint[axis] - frame.origin[axis]]));
  const dot = axis => ['x', 'y', 'z'].reduce((sum, key) => sum + delta[key] * frame[axis][key], 0) / frame.scale;
  const rawFirst = { x: dot('yAxis'), y: dot('zAxis'), z: dot('xAxis') };
  const target = { id: 'drone7', label: 'drone7', camera1Id: 'track-7', camera2Id: 'track-7', class: 'drone',
    ...rawFirst, keypointName: 'center', keypointCount: 1, rangeMeters: Math.hypot(...Object.values(rawFirst)),
    azimuthDeg: 2.7, elevationDeg: -1.8, trackingState: 'measured', quality: 'calibrated',
    measurementAgeMs: 0, reprojectionErrorPx: 1, frameSkewMs: 10 };
  const spatial = { state: 'ready', units: 'm', message: '',
    cameras: { camera1: { x: baseline / 2, y: 0, z: 0 }, camera2: { x: -baseline / 2, y: 0, z: 0 } },
    diagnostics: { calibrationReady: true, baselineMeters: baseline }, targets: [] };
  await evaluate(`(()=>{const pinia=document.querySelector('#app').__vue_app__.config.globalProperties.$pinia;
    window.testCamera=pinia._s.get('camera');window.testCamera.statusRevision++;
    window.testCamera.refreshStatus=async()=>{};
    const monitor=pinia._s.get('monitor');monitor.refresh=async()=>{};monitor.loadSceneConfig=async()=>{};
    monitor.sceneConfig=${JSON.stringify(config)};
    window.testCamera.status={...window.testCamera.status,serviceState:'ready',detecting:false,
      cameras:Object.fromEntries(Object.entries(window.testCamera.status.cameras).map(([id,value])=>[id,{...value,state:'streaming',frameAvailable:true}])),
      spatial:${JSON.stringify(spatial)},source:{mode:'live',state:'live',positionSeconds:0,generation:'initial',videos:{},error:''}};
    return true})()`);
  const idleImage = await capture('01-idle-no-target');
  const idle = await readScene();
  assertNoTargets(idle, 'Idle');
  checks.push({ name: 'idle-has-no-aircraft-or-permanent-simulation-label', passed: true });

  await evaluate(`window.testCamera.status.source={mode:'video',state:'playing',positionSeconds:20,generation:'video-1',videos:{camera1:'isolated-left.mp4',camera2:'isolated-right.mp4'},error:''};true`);
  await capture();
  assertNoTargets(await readScene(), 'Video without detection');
  await evaluate(`window.testCamera.status.detecting=true;true`);
  await capture('02-playing-video-no-real-target');
  assertNoTargets(await readScene(), 'Playing video with no real target');
  checks.push({ name: 'video-source-and-detection-cannot-create-fake-flight', passed: true });

  const receivedBefore = await evaluate(`(()=>{const now=Date.now();window.testCamera.status.spatial.targets=[${JSON.stringify(target)}];return now})()`);
  const measuredImage = await capture('03-real-target-blue-label-red-ripples');
  let state = await readScene();
  assertTarget(state, target.id, Object.values(worldPoint), 'rgb(7, 103, 255)');
  const receivedAfter = await evaluate('Date.now()');
  assert.ok(receivedAfter - receivedBefore < 1500, 'First real target still required the removed 1.5-second delay');
  assert.equal(state.trails.length, 1);
  assert.equal(state.trails[0].id, target.id);
  assert.equal(state.trails[0].points.length, 1);
  const firstObservation = state.trails[0].points[0];
  nearVector([firstObservation.x, firstObservation.y, firstObservation.z], Object.values(rawFirst), 'History changed original measured XYZ');
  assert.ok(firstObservation.receivedAt >= receivedBefore && firstObservation.receivedAt <= receivedAfter);
  const idleRedPixels = redPixelCount(idleImage), measuredRedPixels = redPixelCount(measuredImage);
  const addedRedTintPixels = newRedTintPixels(idleImage, measuredImage);
  assert.ok(addedRedTintPixels > 8, 'Rendered real target did not add red ripple pixels: ' + addedRedTintPixels);
  checks.push({ name: 'real-measurement-renders-immediately-at-original-reference-with-blue-75-percent-label-no-origin-ray',
    passed: true, firstRenderMs: receivedAfter - receivedBefore, position: state.visuals[0].position,
    originalObservation: firstObservation, idleRedPixels, measuredRedPixels, addedRedTintPixels });

  const firstHistory = state.trails;
  const sourceChanges = [
    { mode: 'video', state: 'playing', positionSeconds: 999, generation: 'video-seek' },
    { mode: 'video', state: 'paused', positionSeconds: 0, generation: 4 },
    { mode: 'live', state: 'live', positionSeconds: 57, generation: 'live-2' },
  ];
  for (const change of sourceChanges) {
    await evaluate(`window.testCamera.status.source={...window.testCamera.status.source,...${JSON.stringify(change)}};true`);
    await capture();
    state = await readScene();
    assertTarget(state, target.id, Object.values(worldPoint), 'rgb(7, 103, 255)');
    assert.deepEqual(state.trails, firstHistory, 'Source mode/position/generation rewrote real observation history');
  }
  checks.push({ name: 'source-mode-position-and-generation-do-not-change-real-coordinates-or-receipt-history', passed: true });

  const rawSecond = { x: rawFirst.x + 0.7, y: rawFirst.y + 0.25, z: rawFirst.z + 0.4 };
  const displaySecond = { x: rawSecond.x + 0.2, y: rawSecond.y + 0.1, z: rawSecond.z + 0.3 };
  const second = { ...target, ...rawSecond, displayPosition: displaySecond, displayCompensated: true };
  const secondBefore = await evaluate(`(()=>{const now=Date.now();window.testCamera.status.spatial.targets=[${JSON.stringify(second)}];return now})()`);
  await capture('04-second-real-observation');
  state = await readScene();
  const displayedWorld = Object.values(projectStereoPoint(displaySecond, frame));
  assertTarget(state, target.id, displayedWorld, 'rgb(7, 103, 255)');
  assert.equal(state.trails[0].points.length, 2, 'Two real measurements must create exactly two observations');
  const secondObservation = state.trails[0].points[1];
  nearVector([secondObservation.x, secondObservation.y, secondObservation.z], Object.values(rawSecond), 'History used compensated display XYZ instead of the real measurement');
  assert.deepEqual(state.trails[0].points[0], firstObservation, 'Second observation rewrote first receipt time');
  assert.ok(secondObservation.receivedAt >= secondBefore && secondObservation.receivedAt <= await evaluate('Date.now()'));
  const twoPointHistory = state.trails;
  for (const trackingState of ['predicted', 'held']) {
    const displayed = { x: rawSecond.x + 1.2, y: rawSecond.y + 0.5, z: rawSecond.z - 0.9 };
    const nonMeasured = { ...second, trackingState, displayPosition: displayed, measurementAgeMs: 900 };
    await evaluate(`window.testCamera.status.spatial.targets=[${JSON.stringify(nonMeasured)}];true`);
    await capture(trackingState === 'held' ? '05-held-target-gray-label' : undefined);
    state = await readScene();
    assertTarget(state, target.id, Object.values(projectStereoPoint(displayed, frame)), 'rgb(110, 124, 143)');
    assert.equal(state.tags[0].held, true);
    assert.deepEqual(state.trails, twoPointHistory, trackingState + ' added synthetic observations');
  }
  checks.push({ name: 'two-real-points-retain-original-XYZ-and-receipt-times-predicted-and-held-add-no-trail',
    passed: true, history: twoPointHistory, displayWorld: displayedWorld });
  checks.push({ name: 'held-tag-retains-original-gray-at-75-percent-size', passed: true });

  await evaluate(`window.testCamera.status.detecting=false;true`);
  await capture('06-detection-stopped');
  state = await readScene();
  assertNoTargets(state, 'Stopped detection');
  assert.deepEqual(state.trails, [], 'Stopped detection retained observations');
  await evaluate(`window.testCamera.status.detecting=true;window.testCamera.status.spatial.targets=[${JSON.stringify(target)}];true`);
  await capture();
  assertTarget(await readScene(), target.id, Object.values(worldPoint), 'rgb(7, 103, 255)');
  await evaluate(`window.testCamera.status.cameras.camera2={...window.testCamera.status.cameras.camera2,state:'reconnecting',frameAvailable:false};true`);
  await capture('07-disconnected-clears-target');
  state = await readScene();
  assertNoTargets(state, 'Disconnected stereo camera');
  assert.deepEqual(state.trails, [], 'Disconnected camera retained observations');
  checks.push({ name: 'stopping-detection-and-disconnecting-stereo-clear-glyph-label-and-history', passed: true });
  assert.deepEqual(errors, []);
  finish();
}

require('../desktop/product-main.cjs');
