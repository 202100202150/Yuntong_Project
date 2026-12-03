const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { parse, compileScript } = require('@vue/compiler-sfc');
const vue = require('vue');
const { renderToString } = require('@vue/server-renderer');

const filename = path.join(__dirname, '../src/components/SpatialReadout.vue');
const { descriptor } = parse(fs.readFileSync(filename, 'utf8'), { filename });
const compiled = compileScript(descriptor, { id: 'spatial-readout-test', inlineTemplate: true });
const { outputText } = ts.transpileModule(compiled.content, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
const moduleValue = { exports: {} };
const frameModule = { exports: {} };
const frameCode = ts.transpileModule(fs.readFileSync(path.join(__dirname,'../src/lib/stereo-campus-frame.ts'),'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
vm.runInNewContext(frameCode,{module:frameModule,exports:frameModule.exports,require});
const displayModule = { exports: {} };
const displayCode = ts.transpileModule(fs.readFileSync(path.join(__dirname,'../src/lib/spatial-display.ts'),'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
vm.runInNewContext(displayCode,{module:displayModule,exports:displayModule.exports,require});
const resolve = name => name==='@/lib/stereo-campus-frame' ? frameModule.exports : name==='@/lib/spatial-display' ? displayModule.exports : require(name);
vm.runInNewContext(outputText, { module: moduleValue, exports: moduleValue.exports, require:resolve }, { filename });
const component = moduleValue.exports.default;

const target = {
  id: 'drone1', label: 'drone1', camera1Id: 'C1-1', camera2Id: 'C2-1',
  x: 2, y: 1, z: 10, rangeMeters: 10.247, azimuthDeg: 11.31, elevationDeg: 5.60,
  trackingState: 'measured', quality: 'calibrated',
};
const spatial = { state: 'ready', message: '双目定位有效', units: 'm', cameras: {}, targets: [target], diagnostics: {} };
function render(extra = {}) {
  // Rig-relative measurements are deliberately usable without campus registration.
  return renderToString(vue.createSSRApp({ render: () => vue.h(component, { spatial, detecting: true, connected: true, ...extra }) }));
}

test('valid rig-relative range and signed direction display without campus registration', async () => {
  const html = await render();
  assert.match(html, /双目估测/);
  assert.match(html, /10\.2/);
  assert.match(html, /\+11\.3/);
  assert.match(html, /\+5\.6/);
  assert.match(html, /相对双目中点/);
  assert.match(html, /左 \/ 上为正/);
});

test('held coordinates are explicitly identified as the last valid position', async () => {
  const html = await render({ spatial: { ...spatial, targets: [{ ...target, trackingState: 'held' }] } });
  assert.match(html, /短时保持/);
  assert.match(html, /保持最后可信显示位置/);
  assert.doesNotMatch(html, /双目估测/);
});

test('readout uses backend display-time coordinates and identifies compensation without mutating measurement', async () => {
  const sample = { ...target, displayPosition: { x: 0, y: 0, z: 13 }, displayCompensated: true };
  const html = await render({ spatial: { ...spatial, targets: [sample] } });
  assert.match(html, /13\.0/);
  assert.match(html, /延迟补偿显示/);
  assert.doesNotMatch(html, /\+11\.3/);
  assert.equal(sample.x, 2);
  assert.equal(sample.rangeMeters, target.rangeMeters);
});

test('stopping detection or losing either video suppresses retained measurement values', async () => {
  const stopped = await render({ detecting: false });
  assert.match(stopped, /未开启检测/);
  assert.doesNotMatch(stopped, /<dd/);
  const offline = await render({ connected: false });
  assert.match(offline, /等待 Camera1、Camera2 视频连接/);
  assert.doesNotMatch(offline, /<dd/);
});

test('failed geometry exposes its reason and never displays targets retained by an old response', async () => {
  const html = await render({ spatial: { ...spatial, state: 'no_valid_matches', message: '目标配对未通过重投影校验，请检查外参。' } });
  assert.match(html, /目标配对未通过重投影校验，请检查外参。/);
  assert.doesNotMatch(html, /<dd/);
});

test('incomplete or nonfinite measurements never turn into numeric readouts', async () => {
  for (const invalid of [{ ...target, rangeMeters: null }, { ...target, azimuthDeg: NaN }, { ...target, x: Infinity }]) {
    const html = await render({ spatial: { ...spatial, targets: [invalid] } });
    assert.match(html, /当前定位数据不完整/);
    assert.doesNotMatch(html, /<dd/);
  }
});

test('target selection reads the selected measurement and retains a usable fallback', async () => {
  const multiple = { ...spatial, targets: [target, { ...target, id: 'drone2', label: 'drone2', rangeMeters: 22.345 }] };
  const selected = await render({ spatial: multiple, selectedTargetId: 'drone2' });
  assert.match(selected, /aria-label="测距目标"/);
  assert.match(selected, /22\.3/);
  assert.doesNotMatch(selected, /10\.2/);
  const fallback = await render({ selectedTargetId: 'expired' });
  assert.match(fallback, /10\.2/);
});

test('map readout enlarges distance and XYZ while keeping both direction angles and raw range',async()=>{
  const html=await render({compact:true,spatial:{...spatial,diagnostics:{baselineMeters:5}},sceneConfig:{registered:false,origin:{x:0,y:0,z:0},yawDeg:0,scale:1,stereoProjection:{enabled:true,camera1Anchor:{x:0,y:30,z:10},camera2Anchor:{x:0,y:30,z:-10}}}});
  assert.match(html,/地图等比斜距/);assert.match(html,/41\.0/);assert.match(html,/X 40\.0 · Y 8\.0 · Z 4\.0/);
  assert.match(html,/双目斜距 10\.25 m × 4\.00/);assert.match(html,/\+11\.3/);assert.match(html,/\+5\.6/);
  assert.match(html,/data-testid="map-spatial-readout"/);
});
