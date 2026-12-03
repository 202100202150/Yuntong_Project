import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Router } from 'express';
import { asyncRoute, fault } from './database.mjs';
import { permission } from './auth.mjs';
import { normalizeVideoSource } from './video-source-state.mjs';

const run = promisify(execFile);
const ids = ['camera1', 'camera2'];
const extensions = new Set(['.mp4','.m4v','.mov','.mkv','.avi','.webm','.ts','.mts','.m2ts','.flv']);

export async function probeVideo(filename) {
  const executable = process.env.YUNTONG_FFPROBE || path.resolve(import.meta.dirname, '../../../tools/ffmpeg/ffprobe.exe');
  try {
    const { stdout } = await run(executable, ['-v','error','-select_streams','v:0','-show_entries','stream=codec_type,width,height','-of','json','-i',filename], { windowsHide: true, timeout: 10_000, maxBuffer: 256 * 1024 });
    const video = JSON.parse(stdout).streams?.[0];
    if (video?.codec_type !== 'video' || !(video.width > 0) || !(video.height > 0)) throw Error();
  } catch { throw fault(422, '视频无法读取或不含有效画面，请重新选择视频文件'); }
}

export function createVideoSourceService(store, config, bridge, invalidateStatus, options = {}) {
  const router = Router();
  const probe = options.probe || probeVideo;
  let changing = false;
  const read = async () => {
    try {
      const result = await bridge.request('/v1/status');
      return normalizeVideoSource(result.data?.source);
    } catch {
      return normalizeVideoSource({ ...config.videoInput(), state: 'error', error: '视频服务未连接，请检查本地运行环境' });
    }
  };
  router.get('/monitor/video-source', permission('monitor'), asyncRoute(async (_req, res) => res.json({ source: await read() })));
  router.put('/monitor/video-source', permission('devices'), asyncRoute(async (req, res) => {
    if (changing) throw fault(409, '视频源正在切换，请稍候');
    changing = true;
    try {
      const body = req.body;
      if (!body || !['live','video'].includes(body.mode)) throw fault(400, '请选择实时预览或双路视频');
      const next = { mode: body.mode, videos: {} };
      if (next.mode === 'video') {
        for (const id of ids) {
          const filename = body.videos?.[id];
          if (typeof filename !== 'string' || !path.isAbsolute(filename) || /[\0\r\n]/.test(filename) || !extensions.has(path.extname(filename).toLowerCase())) throw fault(400, '请分别为 Camera1 和 Camera2 选择本地视频文件');
          let stat;
          try { stat = await fs.promises.stat(filename); } catch { throw fault(400, '所选视频不存在或无法访问，请重新选择'); }
          if (!stat.isFile()) throw fault(400, '请选择视频文件');
          next.videos[id] = path.resolve(filename);
        }
        await Promise.all(ids.map(id => probe(next.videos[id])));
      }
      const previous = config.videoInput();
      config.setVideoInput(next);
      let source;
      try {
        const result = await config.apply();
        if (!result.applied) throw Error();
        source = await read();
        if (source.mode !== next.mode || source.state === 'error' || source.error) throw Error();
      } catch {
        config.setVideoInput(previous);
        await config.apply();
        invalidateStatus();
        throw fault(503, '视频源切换失败，已恢复原视频源配置，请检查文件后重试');
      }
      invalidateStatus();
      store.audit(req.user.username, '切换监测视频源', { mode: next.mode });
      res.json({ source, applied: true });
    } finally { changing = false; }
  }));
  return { router };
}
