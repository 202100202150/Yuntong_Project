const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');

// Exercise the real toolbar and rendered model, with an isolated local account.
const work = path.resolve(__dirname, '../work');
fs.mkdirSync(work, { recursive: true });
const profile = fs.mkdtempSync(path.join(work, 'scene-reset-'));
process.env.YUNTONG_PROFILE_DIR = profile;
process.env.YUNTONG_DATA_DIR = path.join(profile, 'data');
process.env.YUNTONG_CAMERA_PROJECT_DIR = path.join(profile, 'no-camera-project');
process.env.YUNTONG_CAMERA_PYTHON = path.join(profile, 'no-python.exe');
const output = process.env.YUNTONG_ACTIONS_OUTPUT || profile;
fs.mkdirSync(output, { recursive: true });
const checks = [], errors = [];
let window, closing = false, origin;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const deadline = setTimeout(() => fail(new Error('Scene reset smoke timed out')), 90000);
function fail(error) { clearTimeout(deadline); console.error(error.stack || error); app.exit(1); }
async function evaluate(code) { return window.webContents.executeJavaScript(code, true); }
async function waitFor(code, message, timeout = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeout) { if (await evaluate(code)) return; await delay(50); }
  throw new Error(message);
}
async function click(label) { await evaluate(`document.querySelector('[aria-label="${label}"]').click()`); }
async function capture() {
  const rect = await evaluate(`(()=>{const r=document.querySelector('.campus-scene>canvas').getBoundingClientRect();return {x:Math.round(r.x),y:Math.round(r.y),width:Math.round(r.width),height:Math.round(r.height)}})()`);
  // A hidden native window may retain its previous compositor frame until capture.
  await window.webContents.capturePage(rect);
  window.webContents.invalidate();
  await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
  await delay(100);
  return window.webContents.capturePage(rect);
}
function pixelDifference(a, b) {
  assert.deepEqual(a.getSize(), b.getSize());
  const first = a.toBitmap(), second = b.toBitmap(); let changed = 0;
  for (let i = 0; i < first.length; i += 4) {
    if (Math.max(Math.abs(first[i] - second[i]), Math.abs(first[i+1] - second[i+1]), Math.abs(first[i+2] - second[i+2])) > 3) changed++;
  }
  return changed / (first.length / 4);
}
async function drag(button) {
  const point = await evaluate(`(()=>{const r=document.querySelector('.campus-scene>canvas').getBoundingClientRect();return {x:Math.round(r.x+r.width*.43),y:Math.round(r.y+r.height*.4)}})()`);
  const input = event => window.webContents.sendInputEvent(event);
  input({type:'mouseMove', ...point}); input({type:'mouseDown', ...point, button, clickCount:1});
  for (let i=1;i<=8;i++) { input({type:'mouseMove',x:point.x+i*12,y:point.y+i*5,button}); await delay(12); }
  input({type:'mouseUp',x:point.x+96,y:point.y+40,button,clickCount:1});
}
async function readView() {
  return evaluate(`(()=>{
    const visited=new WeakSet();
    function find(vnode) {
      if(!vnode||typeof vnode!=='object'||visited.has(vnode))return;
      visited.add(vnode);
      if(vnode.component?.exposed?.getViewState)return vnode.component.exposed.getViewState();
      const nested=find(vnode.component?.subTree);
      if(nested)return nested;
      if(Array.isArray(vnode.children))for(const child of vnode.children){const found=find(child);if(found)return found;}
    }
    const view=find(document.querySelector('#app')._vnode);
    if(!view)throw new Error('Campus component view state is unavailable');
    return view;
  })()`);
}
function nearVector(actual, expected, message) {
  assert.ok(Math.hypot(...actual.map((value, index) => value - expected[index])) < 0.00001, message);
}
function offset(view) {
  return view.position.map((value, index) => value - view.target[index]);
}
async function chordPan(firstButton, secondButton, dx, dy) {
  const point = await evaluate(`(()=>{
    const r=document.querySelector('.campus-scene>canvas').getBoundingClientRect();
    return {x:Math.round(r.x+r.width*.43),y:Math.round(r.y+r.height*.4)};
  })()`);
  await evaluate(`(()=>{
    window.lastScenePointer=null;
    if(window.panTraceInstalled)return;
    window.panTraceInstalled=true;
    window.addEventListener('pointermove',event=>{
      window.lastScenePointer={buttons:event.buttons,x:event.clientX,y:event.clientY};
    },true);
  })()`);
  const input = event => window.webContents.sendInputEvent(event);
  const held = ['leftButtonDown', 'rightButtonDown'];
  input({type:'mouseMove', ...point});
  input({type:'mouseDown', ...point, button:firstButton, modifiers:[firstButton+'ButtonDown'], clickCount:1});
  // Start with a single-button move so the chord must cancel existing inertia.
  input({type:'mouseMove', x:point.x+8, y:point.y+3, button:firstButton, modifiers:[firstButton+'ButtonDown']});
  await delay(20);
  const startPoint={x:point.x+8,y:point.y+3};
  input({type:'mouseDown', ...startPoint, button:secondButton, modifiers:held, clickCount:1});
  await delay(40);
  const locked = await readView();
  for(let i=1;i<=6;i++) {
    input({type:'mouseMove', x:startPoint.x+dx*i/6, y:startPoint.y+dy*i/6, modifiers:held});
    await delay(16);
  }
  await waitFor(
    'window.lastScenePointer?.x==='+JSON.stringify(startPoint.x+dx)+
    '&&window.lastScenePointer?.y==='+JSON.stringify(startPoint.y+dy)+
    '&&window.lastScenePointer?.buttons===3',
    'The final native two-button move did not arrive',
  );
  const moved = await readView();
  assert.ok(Math.hypot(...moved.target.map((value,index)=>value-locked.target[index]))>1, 'Chord did not move map center');
  nearVector(offset(moved), offset(locked), 'Chord changed the locked viewing direction');
  assert.equal(moved.zoom,locked.zoom,'Chord changed zoom');

  const end={x:startPoint.x+dx,y:startPoint.y+dy};
  input({type:'mouseUp', ...end, button:firstButton, modifiers:[secondButton+'ButtonDown'], clickCount:1});
  input({type:'mouseMove',x:end.x+18,y:end.y+12,button:secondButton,modifiers:[secondButton+'ButtonDown']});
  await delay(80);
  const halfReleased = await readView();
  nearVector(halfReleased.target,moved.target,'Releasing one button resumed another drag');
  nearVector(halfReleased.position,moved.position,'Releasing one button rotated the map');
  input({type:'mouseUp',x:end.x+18,y:end.y+12,button:secondButton,clickCount:1});
  await delay(60);
  const released = await readView();
  await delay(600);
  const settled = await readView();
  nearVector(settled.target,released.target,'Map center returned or drifted after release');
  nearVector(settled.position,released.position,'Viewing direction drifted after release');
  const size=window.getContentSize();
  window.setContentSize(size[0]-64,size[1]-40);
  await delay(200);
  const resized=await readView();
  nearVector(resized.target,released.target,'Resize recentered a manually panned view');
  window.setContentSize(...size);
  await delay(200);
  checks.push({name:locked.mode+' '+firstButton+'+'+secondButton+' chord pans and retains center and orientation',passed:true});
  return released;
}
async function assertRestored(baseline, name) {
  await click('恢复校园全景');
  await waitFor(`document.body.innerText.includes('校园全景已恢复')`, 'Reset did not acknowledge completion');
  await delay(800); const restored = await capture();
  const difference = pixelDifference(baseline, restored);
  assert.ok(difference < .005, `${name}: ${Math.round(difference*10000)/100}% of pixels still differ after reset`);
  await delay(500);
  assert.ok(pixelDifference(restored, await capture()) < .001, `${name}: camera kept drifting after reset`);
  checks.push({name,passed:true,changedPixelFraction:difference});
}
app.on('browser-window-created', (_event, created) => {
  if (window) return;
  window=created; window.show=()=>{}; window.webContents.setBackgroundThrottling(false);
  window.webContents.on('console-message', event => { if (event.level==='error') errors.push(event.message); });
  window.webContents.once('did-finish-load', () => run().catch(fail));
});
app.on('will-quit', event => {
  if (!closing) return;
  event.preventDefault();
  (async()=>{
    await assert.rejects(fetch(origin+'/api/auth/status', {signal:AbortSignal.timeout(1500)}));
    const report={ok:true,checks,errors,isolatedProfile:true};
    fs.writeFileSync(path.join(output,'scene-reset-validation.json'),JSON.stringify(report,null,2));
    console.log(JSON.stringify(report,null,2));clearTimeout(deadline);app.exit(0);
  })().catch(fail);
});
async function run() {
  origin=new URL(window.webContents.getURL()).origin;
  const password=randomBytes(24).toString('hex');
  assert.equal(await evaluate(`fetch('/api/auth/setup',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'resetcheck',password:'${password}'})}).then(r=>r.status)`),201);
  await window.loadURL(origin+'/workbench');
  await waitFor(`document.querySelector('[data-testid="campus-scene"]')?.dataset.ready==='true'`, 'Local campus did not load',45000);
  await evaluate('document.fonts.ready.then(()=>true)');await delay(400);
  const baseline=await capture();
  fs.writeFileSync(path.join(output,'scene-reset-default.png'),baseline.toPNG());

  await click('放大三维模型');await click('放大三维模型');await delay(150);
  const zoomed=await capture();assert.ok(pixelDifference(baseline,zoomed)>.05,'Zoom control did not actually change the image');
  fs.writeFileSync(path.join(output,'scene-reset-zoomed.png'),zoomed.toPNG());
  await assertRestored(baseline,'Toolbar restores real zoomed model');
  await chordPan('left','right',84,48);
  await assertRestored(baseline,'Reset restores the full campus after a left-right pan');
  await drag('left');await assertRestored(baseline,'Reset cancels pending rotation inertia');
  await drag('right');await assertRestored(baseline,'Reset cancels pending pan inertia');
  await click('自动环绕观察');await delay(350);await assertRestored(baseline,'Reset stops auto orbit without subsequent drift');
  assert.equal(await evaluate(`document.querySelector('[aria-label="自动环绕观察"]').getAttribute('aria-pressed')`),'false');

  await evaluate(`Array.from(document.querySelectorAll('.scene-toolbar .segmented button')).find(b=>b.textContent==='平面').click()`);
  await click('恢复校园全景');await delay(400);const plan=await capture();
  await click('放大三维模型');
  const pannedPlan=await chordPan('right','left',-72,-44);
  await evaluate(`Array.from(document.querySelectorAll('.scene-toolbar .segmented button')).find(b=>b.textContent==='透视').click()`);
  nearVector((await readView()).target,pannedPlan.target,'Switching projection discarded the panned center');
  await evaluate(`Array.from(document.querySelectorAll('.scene-toolbar .segmented button')).find(b=>b.textContent==='平面').click()`);
  nearVector((await readView()).target,pannedPlan.target,'Returning to plan discarded the panned center');
  await drag('right');await assertRestored(plan,'Plan mode restores complete campus and retains plan projection');
  assert.equal(await evaluate(`document.querySelector('[data-testid="campus-scene"]').dataset.mode`),'2d');
  await click('放大三维模型');await evaluate(`document.querySelector('.campus-scene>canvas').focus()`);
  window.webContents.sendInputEvent({type:'keyDown',keyCode:'Home'});window.webContents.sendInputEvent({type:'keyUp',keyCode:'Home'});
  await delay(500);assert.ok(pixelDifference(plan,await capture())<.005,'Home key did not reset plan');
  checks.push({name:'Home keyboard shortcut restores the same rendered view',passed:true});

  await evaluate(`Array.from(document.querySelectorAll('.scene-toolbar .segmented button')).find(b=>b.textContent==='透视').click()`);
  await assertRestored(baseline,'Already-restored view still gives completion feedback');
  fs.writeFileSync(path.join(output,'scene-reset-restored.png'),(await capture()).toPNG());
  assert.deepEqual(errors,[]);closing=true;window.close();
}
require('../desktop/product-main.cjs');
