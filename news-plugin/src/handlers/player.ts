// 播放器 HTTP 处理
import { parseQuery } from '@songloft/plugin-sdk';
import type { HTTPRequest, HTTPResponse, Song } from '@songloft/plugin-sdk';
import { platformModules } from '../newsSdk/facade';
import { successResponse, errorResponse, badRequestResponse, parseJsonBody } from './response';
import {
  getPlaylists, addToPlaylist, removeFromPlaylist, clearPlaylist,
  getTtsConfig, setTtsConfig,
  buildTtsScript,
  buildReadableText, estimateDuration,
} from '../player';
import { synthesizeWithCache } from '../player/edgeTts';
import { ensureTtsAudioUrl } from '../player/audioFile';
import type { EdgeTtsConfig } from '../player/edgeTts';
import type { PlaylistItem, TtsConfig } from '../player';
import type { NewsItem } from '../types';

/**
 * Uint8Array 转 base64 字符串
 * 宿主 HTTPResponse.body 只接受 string，二进制数据需 base64 编码后返回
 */
function uint8ToBase64(arr: Uint8Array): string {
  let binary = '';
  const chunkSize = 8192;
  for (let i = 0; i < arr.length; i += chunkSize) {
    const chunk = arr.subarray(i, i + chunkSize);
    // String.fromCharCode 一次处理太多参数会栈溢出，分块处理
    binary += String.fromCharCode.apply(null, Array.from(chunk));
  }
  return btoa(binary);
}

/**
 * 把 NewsItem 转成官方 songs.create 的入参
 * - 原生音频：url 填 audioUrl
 * - TTS 新闻：url 填插件内的 TTS 音频流接口，宿主播放时实时生成音频
 *
 * 朗读文本走 buildReadableText（标题 + 来源 + 摘要 + 已有正文）；
 * 正文缺失时 resolve 流程会先拉详情补齐。
 */
type SongInput = {
  url?: string;
  title: string;
  artist?: string;
  album?: string;
  coverUrl?: string;
  duration?: number;
  sourceData?: string;
  dedupKey?: string;
};

function newsToSongInput(news: NewsItem): SongInput | null {
  if (!news || !news.title) return null;

  // 空 id 生成 fallback，避免 dedupKey 无效
  const newsId = news.id || crypto.md5(
    (news.source || 'unknown') + ':' + (news.title || '')
  ).slice(0, 16);

  const isTts = !news.audioUrl;
  const ttsText = buildReadableText(news, news.content);

  // 估算时长（秒），中文约 240 字/分钟
  const estimatedDuration = isTts ? estimateDuration(ttsText, 1.0) : (news.audioDuration || 0);

  // TTS 模式：url 填插件内的 TTS 音频流接口
  // 原生音频模式：url 填 audioUrl
  let url: string;
  if (isTts) {
    const ttsParam = encodeURIComponent(ttsText);
    url = `/api/player/tts-stream?text=${ttsParam}`;
  } else {
    url = news.audioUrl || '';
  }

  const sourceData = JSON.stringify({
    newsId,
    source: news.source,
    sourceUrl: news.url,
    title: news.title,
    artist: news.sourceName || news.author || news.source,
    coverUrl: news.cover,
    isTts,
    ttsText,
  });

  return {
    url,
    title: news.title,
    artist: news.sourceName || news.author || news.source,
    album: '新闻资讯',
    coverUrl: news.cover,
    duration: estimatedDuration,
    sourceData,
    dedupKey: `${news.source}:${newsId}`,
  };
}

/**
 * 组装 TTS 配置：显式查询参数 > 持久化配置。
 * 模块级函数（非对象方法）：SDK router 以普通函数方式调用 handler（handler(req, params)），
 * 不绑定 this，因此不能依赖 this.xxx，否则会报 "this.xxx is not a function"。
 */
async function resolveTtsConfig(query: Record<string, string>): Promise<EdgeTtsConfig> {
  const persisted = await getTtsConfig();
  const queryForceBaidu = query.forceBaidu === '1' || query.forceBaidu === 'true';
  const edgeAllowed = query.useEdge !== '0' && persisted.useEdgeTts !== false;
  return {
    voice: String(query.voice || persisted.voice || 'zh-CN-XiaoxiaoNeural'),
    rate: query.rate ? Number(query.rate) : (persisted.rate ?? 1.0),
    pitch: query.pitch ? Number(query.pitch) : (persisted.pitch ?? 1.0),
    volume: query.volume ? Number(query.volume) : (persisted.volume ?? 1.0),
    forceBaidu: queryForceBaidu || !edgeAllowed,
  };
}

export function createPlayerHandlers() {
  return {
    /**
     * 解析新闻的播放信息（包含 audioUrl、是否支持 TTS 等）
     */
    async resolve(req: HTTPRequest) {
      try {
        if (!req.body) return badRequestResponse('No body');

        const parsed = parseJsonBody(req.body);
        const news = parsed.news as NewsItem;
        const enableTts = parsed.enableTts !== false;

        if (!news) return badRequestResponse('news is required');

        const module = platformModules[news.source];
        let audioUrl = news.audioUrl;
        let audioDuration = news.audioDuration;
        let content = news.content;

        // 如果没有 audioUrl 但有详情，先获取详情（补正文用于全文朗读）
        if (module && (!news.content || !audioUrl)) {
          try {
            const detail = await module.newsDetail.detail(news.id);
            if (detail) {
              audioUrl = detail.news.audioUrl || audioUrl;
              audioDuration = detail.news.audioDuration || audioDuration;
              if (detail.content) content = detail.content;
            }
          } catch (e) {
            // 详情拉取失败不阻塞：退回标题 + 摘要朗读
          }
        }

        const mergedNews: NewsItem = { ...news, audioUrl, audioDuration, content };
        const ttsScript = enableTts ? buildTtsScript(mergedNews, content) : null;
        const readableText = enableTts ? buildReadableText(mergedNews, content) : null;

        return successResponse({
          news: mergedNews,
          audioUrl: audioUrl || null,
          audioDuration: audioDuration || 0,
          hasAudio: !!audioUrl,
          ttsScript,
          readableText,
          ttsEnabled: enableTts,
        });
      } catch (e) {
        return errorResponse('Resolve failed: ' + (e as Error).message);
      }
    },

    /**
     * 添加到播放列表
     */
    async addToPlaylist(req: HTTPRequest) {
      try {
        if (!req.body) return badRequestResponse('No body');

        const parsed = parseJsonBody(req.body);
        const news = parsed.news as NewsItem;
        const listName = String(parsed.listName || 'default');

        if (!news) return badRequestResponse('news is required');

        // 为空 id 生成 fallback，避免播放列表去重和移除失败
        const itemId = news.id || crypto.md5(
          (news.source || 'unknown') + ':' + (news.title || news.url || Date.now())
        ).slice(0, 16);

        const item: PlaylistItem = {
          id: itemId,
          title: news.title,
          source: news.source,
          sourceName: news.sourceName,
          url: news.url,
          cover: news.cover,
          audioUrl: news.audioUrl,
          audioDuration: news.audioDuration,
          summary: news.summary,
          publishTime: news.publishTime,
          addTime: Date.now(),
          // 正文/朗读文本随列表项保存，前端队列连读时无需再次请求详情
          content: news.content,
          ttsText: buildReadableText(news, news.content),
        };

        const success = await addToPlaylist(item, listName);
        return successResponse({ success, message: success ? '已添加' : '已在列表中' });
      } catch (e) {
        return errorResponse('Add failed: ' + (e as Error).message);
      }
    },

    /**
     * 从播放列表移除
     */
    async removeFromPlaylist(req: HTTPRequest) {
      try {
        const query = parseQuery(req.query);
        const id = String(query.id || '');
        const source = String(query.source || '');
        const listName = String(query.listName || 'default');

        if (!id || !source) return badRequestResponse('id and source are required');

        const success = await removeFromPlaylist(id, source, listName);
        return successResponse({ success });
      } catch (e) {
        return errorResponse('Remove failed: ' + (e as Error).message);
      }
    },

    /**
     * 获取播放列表
     */
    async getPlaylists(req: HTTPRequest) {
      try {
        const query = parseQuery(req.query);
        const listName = String(query.listName || 'default');
        const all = await getPlaylists();
        const list = all.find(p => p.name === listName) || { name: listName, items: [] };
        return successResponse(list);
      } catch (e) {
        return errorResponse('Get list failed: ' + (e as Error).message);
      }
    },

    /**
     * 清空播放列表
     */
    async clearPlaylist(req: HTTPRequest) {
      try {
        const query = parseQuery(req.query);
        const listName = String(query.listName || 'default');
        await clearPlaylist(listName);
        return successResponse({ success: true });
      } catch (e) {
        return errorResponse('Clear failed: ' + (e as Error).message);
      }
    },

    /**
     * 获取 TTS 配置
     */
    async getTtsConfig(req: HTTPRequest) {
      try {
        const config = await getTtsConfig();
        return successResponse(config);
      } catch (e) {
        return errorResponse('Get TTS config failed');
      }
    },

    /**
     * 保存 TTS 配置
     */
    async setTtsConfig(req: HTTPRequest) {
      try {
        if (!req.body) return badRequestResponse('No body');

        const parsed = parseJsonBody(req.body);
        const config = parsed as unknown as TtsConfig;
        await setTtsConfig(config);
        return successResponse({ success: true });
      } catch (e) {
        return errorResponse('Save TTS config failed');
      }
    },

    /**
     * 一键获取"可播放新闻"列表
     */
    async getPlayableNews(req: HTTPRequest) {
      try {
        const query = parseQuery(req.query);
        const limit = Number(query.limit) || 30;
        // 全部内置平台都可经 TTS 朗读，与宿主搜索的 PLAYABLE_SOURCES 保持一致
        const platforms = ['weibo', 'zhihu', 'baidu', '36kr', 'ithome', 'huxiu', 'sspai', 'juejin', 'toutiao', 'pengpai', 'wangyi'];

        const promises = platforms.map(async (sourceId) => {
          try {
            const module = platformModules[sourceId];
            if (!module) return { source: sourceId, news: [] };
            const result = await module.newsList.list('', 1, Math.ceil(limit / platforms.length));
            return { source: sourceId, news: result.news };
          } catch (e) {
            return { source: sourceId, news: [] };
          }
        });

        const results = await Promise.all(promises);
        const allNews: NewsItem[] = [];
        for (const r of results) {
          for (const n of r.news) {
            allNews.push({
              ...n,
              hasAudio: !!n.audioUrl,
              canTts: n.ttsEnabled !== false,
              ttsText: buildReadableText(n, n.content),
            });
          }
        }

        // 按发布时间倒序
        allNews.sort((a, b) => b.publishTime - a.publishTime);

        return successResponse({
          news: allNews.slice(0, limit),
          total: allNews.length,
        });
      } catch (e) {
        return errorResponse('Get playable failed: ' + (e as Error).message);
      }
    },

    /**
     * 注册单条新闻到宿主歌曲库
     * - 支持原生音频和TTS两种模式
     * - dedupKey 用 `${source}:${id}`，重复注册会复用同一 Song
     */
    async registerSong(req: HTTPRequest) {
      try {
        if (!req.body) return badRequestResponse('No body');
        const parsed = parseJsonBody(req.body);
        const news = parsed.news as NewsItem;

        if (!news || !news.id || !news.title) {
          return badRequestResponse('news (with id and title) is required');
        }

        const songInput = newsToSongInput(news);
        if (!songInput) return badRequestResponse('invalid news');

        const songs: Song[] = await songloft.songs.create([songInput]);
        const song = songs[0];
        if (!song) return errorResponse('Host refused to create song');

        return successResponse({
          song,
          songId: song.id,
          playableUrl: song.url,
        });
      } catch (e) {
        return errorResponse('Register song failed: ' + (e as Error).message);
      }
    },

    /**
     * 批量注册新闻到宿主歌曲库
     * - 用于"一键加入歌单"场景
     * - 支持原生音频和TTS两种模式
     * - 支持指定 playlistId 自动加入歌单
     */
    async registerBatch(req: HTTPRequest) {
      try {
        if (!req.body) return badRequestResponse('No body');
        const parsed = parseJsonBody(req.body);
        const newsList = (parsed.newsList || parsed.news || []) as NewsItem[];
        const playlistId = parsed.playlistId ? Number(parsed.playlistId) : null;

        songloft.log.info('registerBatch: newsList=' + newsList.length + ', playlistId=' + playlistId);

        if (!Array.isArray(newsList) || newsList.length === 0) {
          return badRequestResponse('newsList is required and must be non-empty');
        }

        const inputs: SongInput[] = [];
        const skipped: { id: string; title: string; reason: string }[] = [];
        for (const n of newsList) {
          if (!n || !n.title) {
            skipped.push({ id: n?.id || '', title: n?.title || '', reason: 'missing title' });
            continue;
          }
          const input = newsToSongInput(n);
          if (input) inputs.push(input);
          else skipped.push({ id: n?.id || '', title: n?.title || '', reason: 'invalid' });
        }

        songloft.log.info('registerBatch: inputs=' + inputs.length + ', skipped=' + skipped.length);

        if (inputs.length === 0) {
          return successResponse({ created: 0, added: 0, skippedCount: skipped.length, skippedItems: skipped });
        }

        let songs: Song[];
        try {
          songs = await songloft.songs.create(inputs);
          songloft.log.info('registerBatch: songs.create returned ' + songs.length + ' songs');
        } catch (hostErr) {
          songloft.log.error('registerBatch: songs.create failed: ' + (hostErr as Error).message);
          return errorResponse('宿主歌曲创建失败: ' + (hostErr as Error).message);
        }
        const songIds = songs.map(s => s.id);
        songloft.log.info('registerBatch: songIds=' + JSON.stringify(songIds.slice(0, 5)) + '...');

        // 目标歌单：优先用调用方指定且真实存在的歌单；否则自动创建/复用「新闻资讯」歌单。
        // 关键修复：remote 歌曲（songs.create 产物）与 radio 类型歌单类型不兼容，
        // 加入 radio 歌单会被宿主计入 skipped（表现为"添加歌单无效"）。故统一使用 normal 类型。
        let targetPlaylistId = playlistId;
        if (targetPlaylistId) {
          try {
            const existing = await songloft.playlists.getById(targetPlaylistId);
            if (!existing) {
              songloft.log.warn('registerBatch: specified playlist ' + targetPlaylistId + ' not found, fallback to auto playlist');
              targetPlaylistId = null;
            }
          } catch {
            songloft.log.warn('registerBatch: getById failed for ' + targetPlaylistId + ', fallback to auto playlist');
            targetPlaylistId = null;
          }
        }

        if (!targetPlaylistId && songIds.length > 0) {
          try {
            const allPlaylists = await songloft.playlists.list();
            songloft.log.info('registerBatch: allPlaylists count=' + allPlaylists.length);
            // 优先复用名为「新闻资讯」的 normal 歌单；其次任意 normal 歌单；都不存在则新建 normal 歌单
            let target = allPlaylists.find((p: any) => p.name === '新闻资讯' && p.type === 'normal')
              || allPlaylists.find((p: any) => p.type === 'normal');
            if (!target) {
              target = await songloft.playlists.create({ name: '新闻资讯', type: 'normal' });
              songloft.log.info('registerBatch: created new normal playlist id=' + (target as any).id);
            }
            targetPlaylistId = (target as any).id;
            songloft.log.info('registerBatch: auto-create/use playlist id=' + targetPlaylistId);
          } catch (e) {
            songloft.log.error('registerBatch: playlist setup failed: ' + (e as Error).message);
            return errorResponse('无法创建/获取新闻歌单: ' + (e as Error).message);
          }
        }

        let added = 0;
        let addSkipped = 0;
        let addError = '';
        if (targetPlaylistId && songIds.length > 0) {
          try {
            const result = await songloft.playlists.addSongs(targetPlaylistId, songIds);
            added = result.added;
            addSkipped = result.skipped;
            songloft.log.info('registerBatch: addSongs added=' + added + ', skipped=' + result.skipped + ', playlist=' + targetPlaylistId);
          } catch (e) {
            addError = (e as Error).message;
            songloft.log.error('registerBatch: addSongs failed: ' + addError);
          }
        } else if (songIds.length === 0) {
          addError = '没有可加入的歌曲';
        } else {
          addError = '未指定目标歌单';
        }

        // 若一首都没加进去，返回明确错误码，前端据此提示"添加歌单失败"而非误报成功
        if (added === 0 && (addError || addSkipped > 0)) {
          const reason = addError || `类型不兼容或歌曲已在歌单中（跳过 ${addSkipped} 首）`;
          return errorResponse('加入歌单失败: ' + reason);
        }

        return successResponse({
          created: songs.length,
          added,
          addSkipped,
          addError,
          playlistId: targetPlaylistId,
          songs,
          skippedCount: skipped.length,
          skippedItems: skipped,
        });
      } catch (e) {
        songloft.log.error('registerBatch: unexpected error: ' + (e as Error).message);
        return errorResponse('Register batch failed: ' + (e as Error).message);
      }
    },

    /**
     * 预生成 TTS 音频并返回可直接播放的 URL（落盘 + getFileUrl）。
     * 供宿主原生播放器 / 蓝牙音箱 / DLNA 投屏使用：拿到的是真实 audio/mpeg 文件 URL，
     * 支持 Range 请求与系统音频输出，而非需要前端解码的 base64 文本。
     * body: { text, voice?, rate?, pitch?, volume?, useEdge?, forceBaidu? }
     * resp: { code:0, data:{ id, url, format:'audio/mpeg' } }
     */
    async ttsPrepare(req: HTTPRequest) {
      try {
        if (!req.body) return badRequestResponse('No body');
        const parsed = parseJsonBody(req.body) as Record<string, unknown>;
        const text = String(parsed.text || '').trim();
        if (!text) return badRequestResponse('text is required');
        if (text.length > 5000) return badRequestResponse('text too long (max 5000 chars)');

        const config = await resolveTtsConfig(parsed as Record<string, string>);
        const { id, url } = await ensureTtsAudioUrl(text, config);
        return successResponse({ id, url, format: 'audio/mpeg' });
      } catch (e) {
        songloft.log.error('ttsPrepare error: ' + (e as Error).message);
        return errorResponse('TTS prepare failed: ' + (e as Error).message);
      }
    },

    /**
     * TTS 音频接口。
     * - format=url（默认）：落盘生成真实音频文件，返回 302 跳转到带 token 的可播放 URL。
     *   宿主原生播放器 / 音箱请求此端点即可直接拉流播放。
     * - format=base64：旧模式，返回 base64 文本供内置页前端解码（兼容）。
     * Edge 优先、失败回落百度。
     */
    async ttsStream(req: HTTPRequest) {
      try {
        const query = parseQuery(req.query);
        const text = String(query.text || '').trim();

        if (!text) {
          return {
            statusCode: 400,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
            body: 'text parameter is required',
          };
        }

        if (text.length > 5000) {
          return {
            statusCode: 400,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
            body: 'text too long (max 5000 chars)',
          };
        }

        const config = await resolveTtsConfig(query);
        songloft.log.info('ttsStream: generating audio for text length=' + text.length);

        // 默认 URL 模式：落盘后用 302 跳转到真实音频文件 URL（音箱/原生播放器友好）
        if (query.format !== 'base64') {
          try {
            const { url } = await ensureTtsAudioUrl(text, config);
            return {
              statusCode: 302,
              headers: {
                'Location': url,
                'Cache-Control': 'public, max-age=86400',
                'X-Audio-Format': 'audio/mpeg',
              },
              body: '',
            };
          } catch (e) {
            songloft.log.warn('ttsStream: URL mode failed, falling back to base64: ' + (e as Error).message);
            // 落盘失败时兜底到 base64，保证内置页仍可播放
          }
        }

        // base64 兼容模式
        const audioBuffer = await synthesizeWithCache(text, config);
        songloft.log.info('ttsStream: audio generated, size=' + audioBuffer.length);
        const base64Audio = uint8ToBase64(audioBuffer);
        const headers: Record<string, string> = {
          'Content-Type': 'text/plain; charset=utf-8',
          'X-Audio-Base64': '1',
          'X-Audio-Size': String(audioBuffer.length),
          'Cache-Control': 'public, max-age=86400',
        };
        return { statusCode: 200, headers, body: base64Audio };
      } catch (e) {
        songloft.log.error('ttsStream error: ' + (e as Error).message);
        return {
          statusCode: 500,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          body: 'TTS generation failed: ' + (e as Error).message,
        };
      }
    },
  };
}
