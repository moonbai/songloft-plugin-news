// 搜索处理
import { parseQuery } from '@songloft/plugin-sdk';
import type { HTTPRequest } from '@songloft/plugin-sdk';
import { sources, platformModules } from '../newsSdk/facade';
import { successResponse, errorResponse, badRequestResponse, parseJsonBody } from './response';
import { cachedToday } from '../cache';
import type { NewsItem } from '../types';

const HOTBOARD_SOURCES = ['baidu', 'zhihu', 'wangyi', 'weibo', '36kr', 'ithome', 'huxiu', 'sspai', 'juejin', 'toutiao', 'pengpai'];

async function loadHotboardNews(sourceId: string, limit: number): Promise<NewsItem[]> {
  const module = platformModules[sourceId];
  if (!module?.hotboard) return [];
  try {
    const boards = await module.hotboard.boards();
    if (boards.length === 0) return [];
    const result = await module.hotboard.list(boards[0].id, 1, limit);
    return result.news;
  } catch {
    return [];
  }
}

/**
 * 使用平台原生搜索接口搜索新闻
 * 如果平台不支持原生搜索或搜索失败，回退到热榜过滤
 */
async function searchNews(sourceId: string, keyword: string, limit: number): Promise<NewsItem[]> {
  const module = platformModules[sourceId];
  if (!module) return [];

  // 优先使用平台原生搜索
  if (module.newsSearch?.search) {
    try {
      const result = await module.newsSearch.search(keyword, 1, limit);
      if (result.news && result.news.length > 0) {
        return result.news;
      }
    } catch {
      // 搜索失败，回退到热榜过滤
    }
  }

  // 回退：从热榜中过滤
  return loadHotboardNews(sourceId, 50).then(news => filterByKeyword(news, keyword));
}

function filterByKeyword(items: NewsItem[], keyword: string): NewsItem[] {
  const kw = keyword.toLowerCase();
  return items.filter(item =>
    (item.title && item.title.toLowerCase().includes(kw)) ||
    (item.summary && item.summary.toLowerCase().includes(kw)) ||
    (item.author && item.author.toLowerCase().includes(kw))
  );
}

function normalizeHot(items: NewsItem[]): NewsItem[] {
  if (items.length === 0) return items;
  const maxHot = Math.max(...items.map(i => i.hot || 0));
  if (maxHot <= 0) return items.map(i => ({ ...i, hotLevel: 0 }));
  return items.map(i => {
    const ratio = (i.hot || 0) / maxHot;
    let hotLevel = 1;
    if (ratio >= 0.9) hotLevel = 5;
    else if (ratio >= 0.7) hotLevel = 4;
    else if (ratio >= 0.5) hotLevel = 3;
    else if (ratio >= 0.25) hotLevel = 2;
    else hotLevel = 1;
    return { ...i, hotLevel };
  });
}

/**
 * 单个平台搜索的软超时（毫秒）。
 * QuickJS 沙箱里的 fetch 可能是串行的，11 个平台若某个卡住会把整轮搜索拖到
 * 超过前端 60s 超时（表现为 "signal is aborted without reason"）。
 * 这里给每个平台设软超时，到点返回空数组，保证 Promise.all 一定在时限内完成。
 */
const PER_PLATFORM_SEARCH_TIMEOUT_MS = 25000;

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) { settled = true; resolve(fallback); }
    }, ms);
    promise.then(
      (val) => { if (!settled) { settled = true; clearTimeout(timer); resolve(val); } },
      () => { if (!settled) { settled = true; clearTimeout(timer); resolve(fallback); } },
    );
  });
}

/** 实际执行跨平台搜索（被当天缓存包裹） */
async function performSearch(
  keyword: string,
  source_id: string,
  page: number,
  page_size: number,
): Promise<{ results: NewsItem[]; total: number }> {
  const sourceIds = source_id === 'all'
    ? HOTBOARD_SOURCES.filter(s => platformModules[s])
    : [source_id].filter(s => platformModules[s]);

  // 每个平台独立软超时：到点返回空数组。由于所有 timer 同时开始计时，
  // Promise.all 最晚在 PER_PLATFORM_SEARCH_TIMEOUT_MS 内完成（即便底层 fetch 串行卡住），
  // 保证后端一定在前端 60s 超时前响应，不再出现 "signal is aborted"。
  const perPlatform = sourceIds.map(sid =>
    withTimeout(
      searchNews(sid, keyword, 30).then(news => normalizeHot(news)),
      PER_PLATFORM_SEARCH_TIMEOUT_MS,
      [] as NewsItem[],
    )
  );

  const results = await Promise.all(perPlatform);

  const allNews: NewsItem[] = [];
  for (const arr of results) {
    if (Array.isArray(arr)) allNews.push(...arr);
  }

  allNews.sort((a, b) => ((b as any).hotLevel || 0) - ((a as any).hotLevel || 0));

  const start = (page - 1) * page_size;
  const pageData = allNews.slice(start, start + page_size);
  return { results: pageData, total: allNews.length };
}

export function createSearchHandlers() {
  return {
    async search(req: HTTPRequest) {
      try {
        const query = parseQuery(req.query);

        let keyword: string, source_id: string, page: number, page_size: number;
        let bodyRefresh = false;

        if (req.body) {
          const parsed = parseJsonBody(req.body);
          keyword = String(parsed.keyword || '');
          source_id = String(parsed.source_id || 'all');
          page = Number(parsed.page) || 1;
          page_size = Number(parsed.page_size) || 20;
          bodyRefresh = parsed.refresh === true || parsed.force === true ||
            parsed.refresh === '1' || parsed.force === '1';
        } else {
          keyword = String(query.keyword || '');
          source_id = String(query.source_id || 'all');
          page = Number(query.page) || 1;
          page_size = Number(query.page_size) || 20;
        }

        if (!keyword) return badRequestResponse('Keyword is required');

        const forceRefresh = query.refresh === '1' || query.force === '1' || bodyRefresh;

        const cacheParams = `${keyword}|${source_id}|p${page}|n${page_size}`;
        const result = await cachedToday(
          'news_search',
          cacheParams,
          () => performSearch(keyword, source_id, page, page_size),
          forceRefresh,
        );
        return successResponse(result);
      } catch (e) {
        return errorResponse('Search failed: ' + (e as Error).message);
      }
    },

    async getSources(req: HTTPRequest) {
      try {
        return successResponse(sources);
      } catch (e) {
        return errorResponse('Failed to get sources');
      }
    },
  };
}
