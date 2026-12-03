import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { startBackend } from '../src/index.mjs';
import { fault } from '../src/product/database.mjs';
import { normalizeStatus } from '../src/normalize/status.mjs';
import { normalizeVideoSource } from '../src/product/video-source-state.mjs';
import { probeVideo } from '../src/product/video-source.mjs';

const run = promisify(execFile);
const root = path.resolve(import.meta.dirname, '../..');
const work = path.join(root, 'work/video-source-20261126/backend-tests');
fs.mkdirSync(work, { recursive: true });
const ids = ['camera1', 'camera2'];
const password = 'video-test-password-2026';

async function fixture(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(work, 'case-'));
  const videos = Object.fromEntries(ids.map((id, i) => {
    const filename = path.join(directory, `Camera${i + 1} 录像.mp4`);
    fs.writeFileSync(filename, 'test-video-validated-by-injected-probe');
    return [id, filename];
  }));
  const events = [], probes = [];
  let configured, restarts = 0, failRestarts = 0, offline = false, failSource = false;
  let source = { mode: 'live', state: 'live', generation: 'initial' };
  const bridge = {
    configure(value) { configured = structuredClone(value); events.push('configure:' + value.env.CAMERA_INPUT_MODE); },
    async restart() {
      restarts++; events.push('restart:' + configured.env.CAMERA_INPUT_MODE);
      if (failRestarts > 0) { failRestarts--; throw Error('fixture restart failed'); }
      const mode = configured.env.CAMERA_INPUT_MODE;
      source = { mode, state: mode === 'video' ? 'ready' : 'live', generation: 'epoch-' + restarts, positionSeconds: 0,
        videos: mode === 'video' ? { camera1: configured.env.CAMERA1_VIDEO_FILE, camera2: configured.env.CAMERA2_VIDEO_FILE } : {} };
      if (failSource) { source.state = 'error'; source.error = 'fixture decode failed'; failSource = false; }
    },
    async stop() {},
    async request(route) {
      if (offline || route !== '/v1/status') throw Error('fixture offline');
      return { data: { source, detection: { running: false }, cameras: {} } };
    },
  };
  const runtime = await startBackend({ port: 0, dataDirectory: path.join(directory, 'data'), staticDirectory: path.join(directory, 'no-ui'),
    startBridge: false, bridge, videoSourceOptions: { probe: async filename => {
      probes.push(filename); events.push('probe:' + path.basename(filename));
      await options.probe?.(filename);
    } } });
  const devices = ids.map((id, i) => ({ id, label: `Camera${i + 1} fixture`, host: `192.0.2.${i + 10}`, port: 554 + i,
    username: 'fixture-user-' + i, password: 'fixture-secret-' + i, channel: i + 1, stream: i ? 'sub' : 'main', path: '/fixture/' + id }));
  runtime.store.set('devices', devices);
  runtime.store.set('monitorSceneConfig', { version: 1, registered: false, origin: { x: 1, y: 2, z: 3 }, yawDeg: 7, scale: 1.5 });
  const calibrationFile = path.join(runtime.store.directory, 'spatial-config.json');
  const calibrationBytes = fs.readFileSync(calibrationFile);
  const settings = () => runtime.store.db.prepare('SELECT key,value FROM settings ORDER BY key').all().map(row => ({ ...row }));
  const initialSettings = settings();
  let cookie = '';
  async function call(route, method = 'GET', body) {
    const response = await fetch(runtime.url + '/api' + route, { method,
      headers: { ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, value: await response.json(), cookie: response.headers.get('set-cookie')?.split(';')[0] };
  }
  async function setup() {
    const result = await call('/auth/setup', 'POST', { username: 'admin', displayName: 'Video Admin', password });
    assert.equal(result.status, 201); cookie = result.cookie;
  }
  t.after(async () => {
    await runtime.close();
    const target = path.resolve(directory);
    assert.ok(target.startsWith(path.resolve(work) + path.sep));
    fs.rmSync(target, { recursive: true, force: true });
  });
  return { runtime, directory, videos, events, probes, call, setup,
    get configured() { return configured; }, get restarts() { return restarts; }, get source() { return source; },
    failRestart: () => { failRestarts++; }, failSource: () => { failSource = true; }, setOffline: value => { offline = value; }, setCookie: value => { cookie = value; },
    unchanged() { assert.deepEqual(settings(), initialSettings); assert.deepEqual(fs.readFileSync(calibrationFile), calibrationBytes); },
  };
}

test('video source endpoints require a session and device-edit permission', async t => {
  const f = await fixture(t);
  assert.equal((await f.call('/monitor/video-source')).status, 401);
  assert.equal((await f.call('/monitor/video-source', 'PUT', { mode: 'video', videos: f.videos })).status, 401);
  await f.setup();
  assert.equal((await f.call('/monitor/video-source')).value.source.mode, 'live');
  assert.equal((await f.call('/users', 'POST', { username: 'operator', displayName: 'Operator', role: 'operator', password })).status, 201);
  const login = await f.call('/auth/login', 'POST', { username: 'operator', password });
  f.setCookie(login.cookie);
  assert.equal((await f.call('/monitor/video-source')).status, 200);
  assert.equal((await f.call('/monitor/video-source', 'PUT', { mode: 'video', videos: f.videos })).status, 403);
  assert.equal(f.restarts, 0); assert.deepEqual(f.probes, []); f.unchanged();
});

test('both files are validated before switching; video and live restore the original connection and calibration settings', async t => {
  const f = await fixture(t); await f.setup();
  // Prime the normal status cache to ensure a source switch invalidates it.
  assert.equal((await f.call('/status')).value.source.mode, 'live');
  const selected = await f.call('/monitor/video-source', 'PUT', { mode: 'video', videos: f.videos });
  assert.equal(selected.status, 200); assert.equal(selected.value.applied, true);
  assert.deepEqual(selected.value.source.videos, Object.fromEntries(ids.map(id => [id, path.basename(f.videos[id])])));
  assert.equal(selected.value.source.state, 'ready');
  assert.equal(f.events.indexOf('restart:video') > f.events.findIndex(event => event.startsWith('probe:')), true);
  assert.equal(f.probes.length, 2);
  assert.ok(f.events.slice(0, f.events.indexOf('restart:video')).filter(event => event.startsWith('probe:')).length === 2);
  assert.equal(f.configured.env.CAMERA_INPUT_MODE, 'video');
  for (const id of ids) assert.equal(f.configured.env[id.toUpperCase() + '_VIDEO_FILE'], f.videos[id]);
  assert.equal((await f.call('/status')).value.source.mode, 'video');
  const cameraEnv = Object.fromEntries(Object.entries(f.configured.env).filter(([key]) => /^CAMERA[12]_/.test(key) && !key.endsWith('_VIDEO_FILE')));
  f.unchanged();
  const live = await f.call('/monitor/video-source', 'PUT', { mode: 'live' });
  assert.equal(live.status, 200); assert.equal(live.value.source.mode, 'live');
  assert.equal((await f.call('/status')).value.source.mode, 'live');
  assert.equal(f.configured.env.CAMERA_INPUT_MODE, 'live');
  assert.equal(f.configured.env.CAMERA1_VIDEO_FILE, ''); assert.equal(f.configured.env.CAMERA2_VIDEO_FILE, '');
  assert.deepEqual(Object.fromEntries(Object.entries(f.configured.env).filter(([key]) => /^CAMERA[12]_/.test(key) && !key.endsWith('_VIDEO_FILE'))), cameraEnv);
  assert.equal(f.restarts, 2); f.unchanged();
});

test('missing paths, nonfiles and unreadable media do not restart or replace a working source', async t => {
  const f = await fixture(t, { probe: filename => { if (filename.endsWith('broken.mp4')) throw fault(422, 'fixture invalid media'); } });
  await f.setup();
  const folder = path.join(f.directory, 'folder.mp4'); fs.mkdirSync(folder);
  const broken = path.join(f.directory, 'broken.mp4'); fs.writeFileSync(broken, 'broken');
  const invalid = [null, {}, { mode: 'other' }, { mode: 'video' },
    { mode: 'video', videos: { camera1: f.videos.camera1 } },
    { mode: 'video', videos: { ...f.videos, camera2: 'relative.mp4' } },
    { mode: 'video', videos: { ...f.videos, camera2: path.join(f.directory, 'missing.mp4') } },
    { mode: 'video', videos: { ...f.videos, camera2: folder } }];
  for (const body of invalid) assert.equal((await f.call('/monitor/video-source', 'PUT', body)).status, 400);
  assert.equal(f.restarts, 0); assert.deepEqual(f.probes, []);
  assert.equal((await f.call('/monitor/video-source', 'PUT', { mode: 'video', videos: { ...f.videos, camera2: broken } })).status, 422);
  assert.equal(f.restarts, 0); assert.equal(f.runtime.config.videoInput().mode, 'live');
  assert.equal((await f.call('/monitor/video-source')).value.source.mode, 'live'); f.unchanged();
});

test('failed runtime switch restores the prior source and allows a subsequent retry', async t => {
  const f = await fixture(t); await f.setup();
  f.failRestart();
  const failed = await f.call('/monitor/video-source', 'PUT', { mode: 'video', videos: f.videos });
  assert.equal(failed.status, 503); assert.equal(f.restarts, 2);
  assert.equal(f.runtime.config.videoInput().mode, 'live');
  assert.equal(f.configured.env.CAMERA_INPUT_MODE, 'live');
  assert.equal((await f.call('/monitor/video-source')).value.source.mode, 'live'); f.unchanged();
  assert.equal((await f.call('/monitor/video-source', 'PUT', { mode: 'video', videos: f.videos })).status, 200);
  assert.equal(f.source.mode, 'video'); f.unchanged();
});

test('concurrent source changes cannot restart the bridge halfway through validation', async t => {
  let release, markEntered;
  const entered = new Promise(resolve => { markEntered = resolve; });
  const validation = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { probe: async () => { markEntered(); await validation; } });
  await f.setup();
  const first = f.call('/monitor/video-source', 'PUT', { mode: 'video', videos: f.videos });
  try {
    await entered;
    assert.equal(f.restarts, 0);
    assert.equal((await f.call('/monitor/video-source', 'PUT', { mode: 'live' })).status, 409);
  } finally { release(); }
  assert.equal((await first).status, 200); assert.equal(f.restarts, 1); f.unchanged();
});

test('a decoder error after successful probing restores the old source instead of claiming the video is ready', async t => {
  const f = await fixture(t); await f.setup(); f.failSource();
  const failed = await f.call('/monitor/video-source', 'PUT', { mode: 'video', videos: f.videos });
  assert.equal(failed.status, 503); assert.equal(f.probes.length, 2); assert.equal(f.restarts, 2);
  assert.equal((await f.call('/monitor/video-source')).value.source.mode, 'live'); f.unchanged();
});

test('an offline bridge retains the selected video mode in status without exposing local paths', async t => {
  const f = await fixture(t); await f.setup();
  const selected = await f.call('/monitor/video-source', 'PUT', { mode: 'video', videos: f.videos });
  assert.equal(selected.status, 200); assert.equal(selected.value.source.mode, 'video');
  f.setOffline(true);
  const status = await f.call('/status');
  assert.equal(status.status, 200); assert.equal(status.value.serviceState, 'error');
  assert.equal(status.value.source.mode, 'video'); assert.equal(status.value.source.state, 'error');
  assert.ok(status.value.source.error);
  assert.deepEqual(status.value.source.videos, Object.fromEntries(ids.map(id => [id, path.basename(f.videos[id])])));
  assert.equal(JSON.stringify(status.value).includes(f.directory), false);
  for (const filename of Object.values(f.videos)) assert.equal(JSON.stringify(status.value).includes(filename), false);
  assert.equal((await f.call('/monitor/video-source')).value.source.mode, 'video');
  assert.equal(f.runtime.config.videoInput().mode, 'video'); f.unchanged();
});

test('public status preserves playback state but strips source paths and malformed values', () => {
  const source = { mode: 'video', state: 'paused', generation: 'epoch-a', positionSeconds: 12.5,
    videos: { camera1: 'E:\\private\\Camera1.mp4', camera2: '/private/Camera2.mp4' }, hiddenPath: 'secret' };
  const normalized = normalizeStatus({ source, detection: { running: false } }).source;
  assert.deepEqual(normalized, { mode: 'video', state: 'paused', generation: 'epoch-a', positionSeconds: 12.5,
    videos: { camera1: 'Camera1.mp4', camera2: 'Camera2.mp4' }, error: '' });
  assert.deepEqual(normalizeVideoSource(undefined), { mode: 'live', state: 'live', generation: '', positionSeconds: 0, videos: {}, error: '' });
  const bad = normalizeVideoSource({ mode: 'video', state: 'unexpected', positionSeconds: -1, videos: { camera1: null, camera2: [] }, generation: 3 });
  assert.equal(bad.state, 'ready'); assert.equal(bad.positionSeconds, 0); assert.equal(bad.generation, '');
  assert.deepEqual(bad.videos, { camera1: '', camera2: '' });
});

test('production ffprobe accepts a real short video and rejects corrupt or audio-only input', async t => {
  const directory = fs.mkdtempSync(path.join(work, 'probe-'));
  t.after(() => { assert.ok(path.resolve(directory).startsWith(path.resolve(work) + path.sep)); fs.rmSync(directory, { recursive: true, force: true }); });
  const ffmpeg = path.join(root, 'tools/ffmpeg/ffmpeg.exe');
  const good = path.join(directory, 'Camera1 真视频.mp4'), audio = path.join(directory, 'audio.wav'), corrupt = path.join(directory, 'corrupt.mp4');
  await run(ffmpeg, ['-v','error','-f','lavfi','-i','color=c=black:s=64x48:r=10','-t','0.2','-an','-c:v','mpeg4',good], { windowsHide: true, timeout: 10_000 });
  await run(ffmpeg, ['-v','error','-f','lavfi','-i','anullsrc=r=8000:cl=mono','-t','0.1',audio], { windowsHide: true, timeout: 10_000 });
  fs.writeFileSync(corrupt, 'not a video');
  await probeVideo(good);
  await assert.rejects(probeVideo(corrupt), error => error.status === 422);
  await assert.rejects(probeVideo(audio), error => error.status === 422);
});
