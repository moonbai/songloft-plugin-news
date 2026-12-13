// 在线 TTS 后端客户端
//
// 设计目标（与用户确认的方案一致）：
//   1. 优先 Edge TTS 兼容 HTTP 服务（OpenAI 风格 /v1/audio/speech）；
//   2. Edge 通道不可用（超时 / 非音频响应 / 抛错）时自动回落到百度翻译 TTS；
//   3. 长文本按句子切段分别合成，再拼接 MP3 字节流；
//   4. LRU 缓存，缓存键包含音色、语速、音调、音量。
//
// 背景：QuickJS 运行时没有 WebSocket 全局，不能使用 edge-tts 的 WS 私有协议；
// 因此 Edge 通道只走 HTTP。若部署环境无法访问任一 Edge 中转服务，回落百度即可。
//
// 已知 Edge 中转镜像：OpenAI 兼容 POST /v1/audio/speech。
// 公开镜像稳定性受反爬/限流影响，全部失败时自动回落百度；
// 部署环境如有自建 Edge 中转，可在后续通过配置项替换该列表。

const EDGE_ENDPOINTS = [
  'https://tts.travisvn.com/v1/audio/speech',
  'https://edge-tts.openaigw.com/v1/audio/speech',
];

const BAIDU_TTS_URL = 'https://fanyi.baidu.com/gettts';
const MAX_CHUNK_LENGTH = 200; // 单条请求安全长度（字符）
const MAX_CACHE_SIZE = 20;
const FETCH_TIMEOUT_MS = 12000;

const DEFAULT_HEADERS: Record<string, string> = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Accept': 'audio/mpeg,audio/*,*/*;q=0.9',
  'Referer': 'https://fanyi.baidu.com/',
};

export interface EdgeTtsConfig {
  voice?: string;
  rate?: number;
  pitch?: number;
  volume?: number;
  /** 强制只用百度（调试/兜底开关，默认 false） */
  forceBaidu?: boolean;
}

// ===== 工具 =====

function splitText(text: string, maxLen: number): string[] {
  if (!text) return [];
  if (text.length <= maxLen) return [text];

  const chunks: string[] = [];
  const parts = text.split(/([。！？.!?;；\n])/g);
  let current = '';

  for (const part of parts) {
    if ((current + part).length > maxLen) {
      if (current.trim()) chunks.push(current.trim());
      if (part.length > maxLen) {
        for (let j = 0; j < part.length; j += maxLen) {
          const slice = part.slice(j, j + maxLen).trim();
          if (slice) chunks.push(slice);
        }
        current = '';
      } else {
        current = part;
      }
    } else {
      current += part;
    }
  }
  if (current.trim()) chunks.push(current.trim());
  return chunks;
}

function concatBuffers(buffers: Uint8Array[]): Uint8Array {
  const total = buffers.reduce((sum, b) => sum + b.length, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const b of buffers) {
    result.set(b, offset);
    offset += b.length;
  }
  return result;
}

/** 带超时的 fetch（QuickJS polyfill 不支持 AbortController） */
async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const timer = new Promise<never>((_, reject) => {
    setTimeout(() => reject(new Error('TTS request timeout')), timeoutMs);
  });
  return Promise.race([fetch(url, init), timer]);
}

function audioBufferFromResponse(resp: Response): Promise<Uint8Array> {
  if (!resp.ok) throw new Error('HTTP ' + resp.status);
  return resp.arrayBuffer().then((ab) => {
    if (!ab || ab.byteLength === 0) throw new Error('Empty audio response');
    return new Uint8Array(ab);
  });
}

// ===== Edge TTS（HTTP / OpenAI 兼容） =====

/** OpenAI 风格语速 → edge rate 倍率；百度 spd 另算 */
function edgeSpeed(rate: number): number {
  // 1.0 → 1.0；0.5 → 0.5；1.5 → 1.5，限制在 0.5～2.0
  return Math.max(0.5, Math.min(2.0, Number(rate) || 1.0));
}

async function edgeTts(chunk: string, config: EdgeTtsConfig): Promise<Uint8Array> {
  const voice = config.voice || 'zh-CN-XiaoxiaoNeural';
  const speed = edgeSpeed(config.rate ?? 1.0);

  let lastError: Error | null = null;
  for (const endpoint of EDGE_ENDPOINTS) {
    try {
      const resp = await fetchWithTimeout(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'audio/mpeg',
        },
        body: JSON.stringify({
          model: 'tts-1',
          input: chunk,
          voice,
          response_format: 'mp3',
          speed,
        }),
      }, FETCH_TIMEOUT_MS);

      const ct = String(resp.headers.get('content-type') || '');
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const ab = await resp.arrayBuffer();
      if (!ab || ab.byteLength < 32) throw new Error('Empty audio response');
      // 网页中转出错时常返回 HTML，简单识别后换下一个端点
      if (ct.includes('text/html')) throw new Error('Edge endpoint returned HTML');
      songloft.log.info('TTS: edge channel ok via ' + endpoint + ' bytes=' + ab.byteLength);
      return new Uint8Array(ab);
    } catch (e) {
      lastError = e as Error;
      songloft.log.warn('TTS: edge endpoint failed (' + endpoint + '): ' + lastError.message);
    }
  }
  throw new Error('All Edge endpoints failed: ' + (lastError ? lastError.message : 'unknown'));
}

// ===== 百度翻译 TTS（兜底通道） =====

async function baiduTts(chunk: string, rate: number): Promise<Uint8Array> {
  // rate 1.0 -> spd 3; rate 1.5 -> spd 5; rate 0.5 -> spd 1
  const spd = Math.max(1, Math.min(7, Math.round(rate * 3)));
  const params = new URLSearchParams();
  params.set('lan', 'zh');
  params.set('text', chunk);
  params.set('spd', String(spd));
  params.set('source', 'web');
  const url = BAIDU_TTS_URL + '?' + params.toString();

  const resp = await fetchWithTimeout(url, { method: 'GET', headers: DEFAULT_HEADERS }, FETCH_TIMEOUT_MS);
  return audioBufferFromResponse(resp);
}

// ===== 对外合成接口 =====

/**
 * 合成单段文本。优先 Edge，失败回落百度。
 */
export async function synthesizeToBuffer(text: string, config: EdgeTtsConfig = {}): Promise<Uint8Array> {
  const rate = config.rate ?? 1.0;
  const chunks = splitText(text, MAX_CHUNK_LENGTH);
  if (chunks.length === 0) throw new Error('No text to synthesize');

  songloft.log.info('TTS: synthesizing ' + chunks.length + ' chunks, total ' + text.length + ' chars, rate=' + rate);

  const buffers: Uint8Array[] = [];
  const useEdge = !config.forceBaidu;

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    songloft.log.info('TTS: chunk ' + (i + 1) + '/' + chunks.length + ' len=' + chunk.length);

    let buf: Uint8Array | null = null;
    if (useEdge) {
      try {
        buf = await edgeTts(chunk, config);
      } catch (e) {
        songloft.log.warn('TTS: edge failed, falling back to baidu: ' + (e as Error).message);
      }
    }
    if (!buf) {
      buf = await baiduTts(chunk, rate);
    }
    if (buf && buf.length > 0) buffers.push(buf);
  }

  if (buffers.length === 0) throw new Error('No audio data received from TTS service');
  const total = buffers.reduce((s, b) => s + b.length, 0);
  songloft.log.info('TTS: succeeded, ' + buffers.length + ' chunks, ' + total + ' bytes');
  return concatBuffers(buffers);
}

// ===== LRU 缓存 =====

const ttsCache = new Map<string, Uint8Array>();

export async function synthesizeWithCache(text: string, config: EdgeTtsConfig = {}): Promise<Uint8Array> {
  const cacheKey = crypto.md5(
    text + '|' + (config.voice || '') + '|' + config.rate + '|' + config.pitch + '|' + config.volume + '|' + (config.forceBaidu ? 'baidu' : 'auto')
  );

  const cached = ttsCache.get(cacheKey);
  if (cached) {
    songloft.log.info('TTS: cache hit');
    return cached;
  }

  const audio = await synthesizeToBuffer(text, config);

  if (ttsCache.size >= MAX_CACHE_SIZE) {
    const firstKey = ttsCache.keys().next().value;
    if (firstKey) ttsCache.delete(firstKey);
  }
  ttsCache.set(cacheKey, audio);

  return audio;
}
