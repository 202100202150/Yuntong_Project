const { app, dialog } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');

// Use the real desktop entry and compiled Vue page, with no live cameras or user profile.
const work = path.resolve(__dirname, '../work');
fs.mkdirSync(work, { recursive: true });
const profile = fs.mkdtempSync(path.join(work, 'spatial-readout-'));
process.env.YUNTONG_PROFILE_DIR = profile;
process.env.YUNTONG_DATA_DIR = path.join(profile, 'data');
process.env.YUNTONG_CAMERA_PROJECT_DIR = path.join(profile, 'no-camera-project');
process.env.YUNTONG_CAMERA_PYTHON = path.join(profile, 'no-python.exe');
const checks = [], errors = [];
let window, finished = false;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const deadline = setTimeout(() => fail(new Error('Spatial readout smoke timed out')), 90000);
dialog.showErrorBox = (title, message) => fail(new Error(title + ': ' + message));
function fail(error) {
  if (finished) return;
  finished = true;
  clearTimeout(deadline);
  console.error(error.stack || error);
  fs.writeFileSync(path.join(profile, 'validation.json'), JSON.stringify({ ok: false, error: error.message, checks, errors }, null, 2));
  app.exit(1);
}
async function evaluate(code) { return window.webContents.executeJavaScript(code, true); }
async function waitFor(code, message) {
  const start = Date.now();
  while (Date.now() - start < 10000) {
    if (await evaluate(code)) return;
    await delay(50);
  }
  throw new Error(message);
}
async function readout() {
  return evaluate(`(()=>{
    const element=document.querySelector('[data-testid="spatial-readout"]');
    const rect=element.getBoundingClientRect();
    return {text:element.innerText,values:[...element.querySelectorAll('dd')].map(item=>item.textContent.trim()),
      visible:rect.width>0&&rect.height>0&&rect.top>=0&&rect.bottom<=innerHeight&&getComputedStyle(element).visibility==='visible',
      registered:document.querySelector('[data-testid="campus-scene"]').dataset.registered};
  })()`);
}
app.on('browser-window-created', (_event, created) => {
  if (window) return;
  window = created;
  window.show = () => {};
  window.webContents.setBackgroundThrottling(false);
  window.webContents.on('console-message', event => { if (event.level === 'error') errors.push(event.message); });
  window.webContents.once('did-finish-load', () => run().catch(fail));
});
async function run() {
  const origin = new URL(window.webContents.getURL()).origin;
  const password = randomBytes(24).toString('hex');
  assert.equal(await evaluate(`fetch('/api/auth/setup',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'rangecheck',password:${JSON.stringify(password)}})}).then(response=>response.status)`), 201);
  await window.loadURL(origin + '/workbench');
  await waitFor(`Boolean(document.querySelector('[data-testid="spatial-readout"]')&&document.querySelector('[data-testid="campus-scene"]'))`, 'Compiled monitoring page did not bind the new readout');
  await evaluate(`(()=>{
    const pinia=document.querySelector('#app').__vue_app__.config.globalProperties.$pinia;
    window.mockCamera=pinia._s.get('camera');
    window.mockCamera.refreshStatus=async()=>{};
    return true;
  })()`);
  // Let the first real status response settle before replacing this isolated store.
  await delay(300);
  await evaluate(`(()=>{
    const camera=window.mockCamera;
    camera.status={...camera.status,serviceState:'ready',error:'',detecting:true,
      cameras:Object.fromEntries(Object.entries(camera.status.cameras).map(([id,value])=>[id,{...value,state:'streaming',frameAvailable:true}])),
      spatial:{state:'ready',message:'双目定位有效',units:'m',cameras:{},diagnostics:{},targets:[{
        id:'drone1',label:'drone1',camera1Id:'C1-1',camera2Id:'C2-1',class:'drone',keypointName:'center',
        x:2.5,y:1.5,z:11.9,rangeMeters:12.2519,azimuthDeg:11.865,elevationDeg:7.032,
        trackingState:'measured',quality:'calibrated',keypointCount:1,reprojectionErrorPx:1.2,frameSkewMs:10
      }]}};
    return true;
  })()`);
  await waitFor(`document.querySelector('[data-testid="spatial-readout"]').innerText.includes('12.3')`, 'Raw rig-relative range did not reach the compiled main page');
  const measured = await readout();
  assert.equal(measured.registered, 'false');
  assert.equal(measured.visible, true);
  assert.deepEqual(measured.values, ['12.3 m', '+11.9°', '+7.0°']);
  assert.match(measured.text, /双目估测/);
  assert.match(measured.text, /相对双目中点/);
  checks.push({ name: 'main-page-shows-rig-range-and-direction-without-campus-registration', passed: true, ...measured });
  await evaluate(`Object.assign(window.mockCamera.status.spatial.targets[0],{displayPosition:{x:0,y:0,z:13},displayCompensated:true});true`);
  await waitFor(`document.querySelector('[data-testid="spatial-readout"]').innerText.includes('13.0')`, 'Compensated display point did not reach the compiled readout');
  assert.match((await readout()).text, /延迟补偿显示/);
  assert.equal(await evaluate(`window.mockCamera.status.spatial.targets[0].x`), 2.5);
  checks.push({ name: 'display-time-values-leave-real-measured-xyz-untouched', passed: true });
  await evaluate(`delete window.mockCamera.status.spatial.targets[0].displayPosition;delete window.mockCamera.status.spatial.targets[0].displayCompensated;true`);
  await evaluate(`window.mockCamera.status.spatial.targets[0].trackingState='held';true`);
  await waitFor(`document.querySelector('[data-testid="spatial-readout"]').innerText.includes('保持最后可信显示位置')`, 'Held state did not reach the readout');
  checks.push({ name: 'main-page-identifies-short-held-position', passed: true });
  await evaluate(`window.mockCamera.status.detecting=false;true`);
  await waitFor(`!document.querySelector('[data-testid="spatial-readout"] dd')`, 'Stopping detection left numeric readings visible');
  assert.match((await readout()).text, /未开启检测/);
  checks.push({ name: 'stopping-detection-hides-retained-distance-and-direction', passed: true });
  await evaluate(`window.mockCamera.status.detecting=true;window.mockCamera.status.cameras.camera2.state='reconnecting';true`);
  await waitFor(`document.querySelector('[data-testid="spatial-readout"]').innerText.includes('等待 C1、C2 视频连接')`, 'Disconnecting C2 did not suppress old readings');
  assert.equal((await readout()).values.length, 0);
  checks.push({ name: 'disconnecting-either-stereo-camera-hides-retained-readings', passed: true });
  const ts=require('typescript');
  const presetModule={exports:{}};
  const presetCode=ts.transpileModule(fs.readFileSync(path.resolve(__dirname,'../../frontend/src/lib/campus-rooftop-preset.ts'),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS}}).outputText;
  new Function('exports','module',presetCode)(presetModule.exports,presetModule);
  const projection=presetModule.exports.createRooftopProjection();
  await evaluate(`(()=>{
    const pinia=document.querySelector('#app').__vue_app__.config.globalProperties.$pinia,monitor=pinia._s.get('monitor');
    monitor.sceneConfig={registered:false,origin:{x:0,y:0,z:0},yawDeg:0,scale:1,cameraPositions:{},cameraDirections:{},stereoProjection:${JSON.stringify(projection)}};
    const camera=window.mockCamera;camera.status.cameras.camera2.state='streaming';
    camera.status.spatial={...camera.status.spatial,state:'ready',cameras:{camera1:{x:2.5,y:0,z:0},camera2:{x:-2.5,y:0,z:0}},diagnostics:{calibrationReady:true,baselineMeters:5},targets:[{...camera.status.spatial.targets[0],x:1.2,y:1,z:6,rangeMeters:Math.hypot(1.2,1,6),azimuthDeg:11.31,elevationDeg:9.28,trackingState:'measured'}]};
    return true;
  })()`);
  await waitFor(`document.querySelector('[data-testid="campus-scene"]').dataset.ready==='true'&&document.querySelector('[data-testid="campus-scene"]').dataset.rangeRays==='1'`, 'The real scene did not finish loading and render its distance ray');
  const sceneState=()=>evaluate(`(()=>{
    const visited=new WeakSet();function find(v){if(!v||typeof v!=='object'||visited.has(v))return;visited.add(v);if(v.component?.exposed?.getSpatialViewState)return v.component.exposed;const own=find(v.component?.subTree);if(own)return own;if(Array.isArray(v.children))for(const child of v.children){const found=find(child);if(found)return found;}}
    const component=find(document.querySelector('#app')._vnode);window.mapComponent=component;return component.getSpatialViewState();
  })()`);
  const mapped=await sceneState();assert.equal(mapped.registered,true);assert.equal(mapped.rays,1);
  for(const id of ['camera1','camera2']){
    const expected=projection[id+'Anchor'],marker=mapped.markers.find(item=>item.id===id);
    assert.ok(marker);assert.ok(Math.hypot(...marker.position.map((value,index)=>value-expected[['x','y','z'][index]]))<1e-8);
  }
  assert.match(await evaluate(`document.querySelector('[data-testid="map-spatial-readout"]').innerText`),/地图等比斜距/);
  assert.match(await evaluate(`document.querySelector('[data-testid="map-spatial-readout"]').innerText`),/X 前 \/ Y 左 \/ Z 上/);
  checks.push({name:'rooftop-anchors-scale-axes-and-real-distance-ray-render-in-map',passed:true,frame:mapped.frame,markers:mapped.markers});
  const canvasRect=await evaluate(`(()=>{const r=document.querySelector('[data-testid="campus-scene"]').getBoundingClientRect();return{x:Math.round(r.x),y:Math.round(r.y),width:Math.round(r.width),height:Math.round(r.height)}})()`);
  await window.webContents.capturePage(canvasRect);
  window.webContents.invalidate();
  await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
  await delay(150);
  fs.writeFileSync(path.join(profile,'map-mock-verification.png'),(await window.webContents.capturePage(canvasRect)).toPNG());
  await evaluate(`window.mapComponent.switchMode('2d');true`);
  assert.equal((await sceneState()).rays,1);
  checks.push({name:'plan-view-keeps-rooftop-target-and-distance-ray',passed:true});
  if (process.env.YUNTONG_CONTINUITY_POLLS) {
    const polls = JSON.parse(fs.readFileSync(process.env.YUNTONG_CONTINUITY_POLLS, 'utf8'));
    const first = polls.findIndex(row => row.outputs.length);
    const rows = polls.slice(first);
    assert.ok(first >= 0 && rows.length > 200);
    assert.ok(rows.every(row => row.outputs.length === 1), 'Replay contains a real output gap');
    const rendering = await evaluate(`(async()=>{
      const rows=${JSON.stringify(rows.map(row => row.outputs))};
      let missing=0;const states={};
      for(const targets of rows){
        window.mockCamera.status.spatial.targets=targets;
        // Flush Vue's queued DOM updates; hidden windows need not paint one
        // frame per synthetic poll to verify numeric readout continuity.
        await Promise.resolve();await Promise.resolve();
        for(const id of ['spatial-readout','map-spatial-readout']){
          const element=document.querySelector('[data-testid="'+id+'"]');
          if(!element||element.querySelectorAll('dd').length!==3)missing++;
        }
        states[targets[0].trackingState]=(states[targets[0].trackingState]||0)+1;
      }
      return {rows:rows.length,missing,states};
    })()`);
    assert.equal(rendering.missing, 0, 'Compiled map or main readout lost values during the real-poll replay');
    checks.push({name:'real-poll-replay-keeps-both-compiled-readouts-continuous',passed:true,...rendering});
  }
  await evaluate(`window.mockCamera.status.detecting=false;true`);
  await waitFor(`document.querySelector('[data-testid="campus-scene"]').dataset.rangeRays==='0'`,'Stopping detection retained a map range ray');
  assert.equal((await sceneState()).markers.filter(marker=>marker.kind==='camera').length,2);
  checks.push({name:'stopping-clears-range-target-but-keeps-rooftop-cameras',passed:true});
  assert.deepEqual(errors, []);
  const report = { ok: true, productionMain: 'desktop/product-main.cjs', renderer: 'frontend/dist', profile, isolatedProfile: true, checks, errors };
  fs.writeFileSync(path.join(profile, 'validation.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  finished = true;
  clearTimeout(deadline);
  window.close();
}
require('../desktop/product-main.cjs');
