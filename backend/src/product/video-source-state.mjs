import path from 'node:path';

export function normalizeVideoSource(value) {
  const video = value?.mode === 'video';
  const states = ['ready', 'playing', 'paused', 'ended', 'error'];
  const name = id => typeof value?.videos?.[id] === 'string'
    ? path.win32.basename(path.posix.basename(value.videos[id])).slice(0, 255) : '';
  return {
    mode: video ? 'video' : 'live',
    state: video ? states.includes(value?.state) ? value.state : 'ready' : 'live',
    generation: typeof value?.generation === 'string' ? value.generation.slice(0, 128) : '',
    positionSeconds: Number.isFinite(value?.positionSeconds) && value.positionSeconds >= 0 ? value.positionSeconds : 0,
    videos: video ? { camera1: name('camera1'), camera2: name('camera2') } : {},
    error: typeof value?.error === 'string' ? value.error.slice(0, 240) : '',
  };
}
