// TTS 音频落盘与可播放 URL 生成
//
// 目的：让新闻朗读既能被插件内置页播放，也能被宿主原生播放器 / 蓝牙音箱 /
// DLNA / 投屏音箱像普通音频一样拉流播放。
//
// 背景：旧实现把 MP3 以 base64 文本塞进 HTTP body（text/plain），只有内置页
// 前端手动 atob 解码后才能播；原生播放器与音箱无法处理 base64 文本。
//
// 新实现：合成后的 MP3 写入插件 data 目录，用 songloft.plugin.getFileUrl()
// 生成带 access_token 的绝对 URL。该 URL 指向真实 audio/mpeg 文件，支持
// Range 请求与 HTTP 缓存，宿主原生播放器 / 音箱可直接拉流。

import { synthesizeWithCache } from './edgeTts';
import { getTtsConfig } from './storage';
import type { EdgeTtsConfig } from './edgeTts';

// 音频缓存目录（相对插件 data 目录，需要 plugin.json 的 fs 权限）
const TTS_CACHE_DIR = 'tts-cache';

/** Uint8Array → base64（分块避免栈溢出），用于 fs.writeFile 的 base64 编码写入 */
function uint8ToBase64(arr: Uint8Array): string {
  let binary = '';
  const chunk = 8192;
  for (let i = 0; i < arr.length; i += chunk) {
    binary += String.fromCharCode.apply(null, Array.from(arr.subarray(i, i + chunk)));
  }
  return btoa(binary);
}

/**
 * 生成稳定的短 ID（32 位 hex），避免把整段朗读文本塞进 URL。
 * 与 synthesizeWithCache 的 cacheKey 规则保持一致。
 */
export function ttsAudioId(text: string, config: EdgeTtsConfig = {}): string {
  return crypto.md5(
    text +
      '|' + (config.voice || '') +
      '|' + (config.rate ?? 1) +
      '|' + (config.pitch ?? 1) +
      '|' + (config.volume ?? 1) +
      '|' + (config.forceBaidu ? 'baidu' : 'auto')
  );
}

/** 当前持久化音色配置 → EdgeTtsConfig */
async function currentConfig(override?: EdgeTtsConfig): Promise<EdgeTtsConfig> {
  try {
    const c = await getTtsConfig();
    return {
      voice: override?.voice || c.voice || 'zh-CN-XiaoxiaoNeural',
      rate: override?.rate ?? c.rate ?? 1.0,
      pitch: override?.pitch ?? c.pitch ?? 1.0,
      volume: override?.volume ?? c.volume ?? 1.0,
      forceBaidu: override?.forceBaidu ?? (c.useEdgeTts === false),
    };
  } catch {
    return override || { voice: 'zh-CN-XiaoxiaoNeural' };
  }
}

/**
 * 确保文本对应的 MP3 已落盘，返回宿主/前端可直接播放的绝对 URL。
 * 已存在则直接复用（持久化缓存，重启后仍有效）。
 */
export async function ensureTtsAudioUrl(text: string, override?: EdgeTtsConfig): Promise<{ id: string; url: string }> {
  const clean = String(text || '').trim();
  if (!clean) throw new Error('text is required');

  const config = await currentConfig(override);
  const id = ttsAudioId(clean, config);
  const filePath = `${TTS_CACHE_DIR}/${id}.mp3`;

  try {
    if (!(await songloft.fs.exists(filePath))) {
      const audio = await synthesizeWithCache(clean, config);
      await songloft.fs.mkdir(TTS_CACHE_DIR, { recursive: true });
      await songloft.fs.writeFile(filePath, uint8ToBase64(audio), { encoding: 'base64' });
      songloft.log.info('TTS audio saved: ' + filePath + ' bytes=' + audio.length);
    } else {
      songloft.log.info('TTS audio cache hit: ' + filePath);
    }
  } catch (e) {
    // 落盘失败（如无 fs 权限）时无法提供真实流，向上抛出由调用方兜底
    songloft.log.error('ensureTtsAudioUrl failed: ' + (e as Error).message);
    throw e;
  }

  const url = await songloft.plugin.getFileUrl(filePath);
  return { id, url };
}
