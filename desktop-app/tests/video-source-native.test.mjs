import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function fixture() {
  const callbacks = new Map(), requests = [];
  const mainFrame = { url: 'http://127.0.0.1:8300/workbench' };
  const sender = { mainFrame };
  const owner = { isDestroyed: () => false };
  const knownWindows = new Map([[owner, 'main']]);
  const state = { response: { canceled: false, filePaths: ['E:\\videos\\Camera1.mp4'] }, isFile: true };
  const source = fs.readFileSync(path.join(root, 'desktop/product-main.cjs'), 'utf8');
  const body = source.slice(source.indexOf('function registerWindowControls()'), source.indexOf('\nfunction createWindow()'));
  vm.runInNewContext(body + '\nregisterWindowControls();', {
    ipcMain: { handle: (name, fn) => callbacks.set(name, fn) },
    BrowserWindow: { fromWebContents: value => value === sender ? owner : null },
    knownWindows, isSameOrigin: url => url.startsWith('http://127.0.0.1:8300/'),
    dialog: { showOpenDialog: async (window, options) => { requests.push({ window, options }); return state.response; } },
    fs: { statSync: () => ({ isFile: () => state.isFile }) }, path: path.win32,
    windowState: () => ({}), setImmediate,
  }, { filename: 'production-registerWindowControls' });
  return { pick: callbacks.get('yuntong:select-video'), requests, state, sender, owner, event: { sender, senderFrame: mainFrame } };
}

test('native video picker identifies the camera and returns a path without loading video bytes', async () => {
  const h = fixture();
  const picked = await h.pick(h.event, 'camera1');
  assert.equal(picked.path, 'E:\\videos\\Camera1.mp4');
  assert.equal(picked.name, 'Camera1.mp4');
  assert.equal(h.requests[0].window, h.owner);
  assert.match(h.requests[0].options.title, /Camera1/);
  assert.deepEqual(Array.from(h.requests[0].options.properties), ['openFile']);
  assert.ok(h.requests[0].options.filters[0].extensions.includes('mp4'));
  h.state.response = { canceled: false, filePaths: ['E:\\videos\\Camera2.mkv'] };
  await h.pick(h.event, 'camera2');
  assert.match(h.requests[1].options.title, /Camera2/);
});

test('cancelled picks return null; directories and invalid camera ids are rejected', async () => {
  const h = fixture();
  h.state.response = { canceled: true, filePaths: [] };
  assert.equal(await h.pick(h.event, 'camera1'), null);
  await assert.rejects(h.pick(h.event, 'camera3'), /未知视频通道/);
  h.state.response = { canceled: false, filePaths: ['E:\\videos'] };
  h.state.isFile = false;
  await assert.rejects(h.pick(h.event, 'camera1'), /有效的视频文件/);
  h.state.isFile = true;
  h.state.response = { canceled: false, filePaths: ['relative.mp4'] };
  await assert.rejects(h.pick(h.event, 'camera1'), /有效的视频文件/);
});

test('an unknown window, child frame, or outside origin cannot open the native file picker', async () => {
  const h = fixture();
  await assert.rejects(h.pick({ sender: {}, senderFrame: h.event.senderFrame }, 'camera1'), /not permitted/);
  await assert.rejects(h.pick({ sender: h.sender, senderFrame: { url: h.event.senderFrame.url } }, 'camera1'), /not permitted/);
  h.event.senderFrame.url = 'https://outside.example/';
  await assert.rejects(h.pick(h.event, 'camera1'), /not permitted/);
  assert.equal(h.requests.length, 0);
});

test('sandboxed preload exposes only a typed native picker call, without filesystem access', async () => {
  const calls = [];
  let api;
  vm.runInNewContext(fs.readFileSync(path.join(root, 'desktop/product-preload.cjs'), 'utf8'), {
    require: name => { assert.equal(name, 'electron'); return { contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } }, ipcRenderer: { invoke: async (...args) => { calls.push(args); return null; } } }; },
    process: { platform: 'win32' },
  });
  assert.equal(await api.selectVideo('camera2'), null);
  assert.deepEqual(calls, [['yuntong:select-video', 'camera2']]);
  assert.equal(Object.isFrozen(api), true);
  assert.equal(api.readFile, undefined);
});
