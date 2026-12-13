import httpFetch from '../request';
import type { NewsItem, CategoryItem } from '../../types';
import type { NewsListResult, NewsDetailResult, NewsSearchResult, PlatformModule } from '../types';

/** 解码 HTML 实体（少数派 feed 的 description 含 &lt;a href=&#34;... 等实体） */
function decodeEntities(text: string): string {
  const cp = (n: number): string => {
    try { return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ''; } catch { return ''; }
  };
  return String(text || '')
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'").replace(/&nbsp;/gi, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => cp(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec) => cp(parseInt(dec, 10)))
    .replace(/&amp;/gi, '&');
}

/** 将 HTML 片段清洗为纯文本：双重解码 → 去标签/属性 → 折叠空白 */
function cleanHtmlText(text: string): string {
  let s = decodeEntities(String(text || ''));
  s = decodeEntities(s);
  s = s.replace(/<\/?[a-zA-Z][^>]*>/g, ' ').replace(/<[^>]*>/g, ' ');
  s = s.replace(/\b[a-zA-Z-]+="[^"]*"/g, ' ').replace(/\b[a-zA-Z-]+='[^']*'/g, ' ');
  s = s.replace(/[<>]/g, ' ');
  return s.replace(/\s+/g, ' ').trim();
}

/** 规范化详情 URL：RSS link 可能是纯数字 id 或相对路径，统一成绝对地址 */
function normalizeUrl(id: string, rawUrl: string): string {
  let u = decodeEntities(String(rawUrl || '')).trim();
  if (/^https?:\/\//i.test(u)) return u;
  if (/^\/\//.test(u)) return 'https:' + u;
  if (/^\/post\//.test(u)) return 'https://sspai.com' + u;
  // 纯数字 id
  if (/^\d+$/.test(String(id))) return `https://sspai.com/post/${id}`;
  return u || (id ? `https://sspai.com/post/${id}` : 'https://sspai.com');
}

function normalizeItem(item: any): NewsItem {
  const rawId = String(item.id || item.aid || '');
  // id 若已是完整 URL，提取出末尾数字作为稳定 id
  const idMatch = rawId.match(/\/post\/(\d+)/);
  const finalId = idMatch ? idMatch[1] : rawId;
  return {
    id: finalId,
    title: cleanHtmlText(item.title || ''),
    url: normalizeUrl(finalId, item.url || item.link || ''),
    source: 'sspai',
    sourceName: '少数派',
    author: cleanHtmlText(item.author || item.author_name || ''),
    publishTime: Number(item.released_time || item.publishTime || Date.now()) * 1000,
    summary: cleanHtmlText(item.summary || item.description || ''),
    cover: String(item.cover || item.banner || ''),
    hot: Number(item.like_count || item.view_count || 0),
  };
}

function parseRss(xml: string): any[] {
  const items: any[] = [];
  const itemRegex = /<item>([\s\S]*?)<\/item>/g;
  let match;
  
  while ((match = itemRegex.exec(xml)) !== null) {
    const itemXml = match[1];
    const titleMatch = itemXml.match(/<title><!\[CDATA\[([\s\S]*?)\]\]><\/title>/) || itemXml.match(/<title>([\s\S]*?)<\/title>/);
    const linkMatch = itemXml.match(/<link>([\s\S]*?)<\/link>/);
    const descMatch = itemXml.match(/<description><!\[CDATA\[([\s\S]*?)\]\]><\/description>/) || itemXml.match(/<description>([\s\S]*?)<\/description>/);
    const pubDateMatch = itemXml.match(/<pubDate>([\s\S]*?)<\/pubDate>/);
    const guidMatch = itemXml.match(/<guid[^>]*>([\s\S]*?)<\/guid>/);
    const creatorMatch = itemXml.match(/<dc:creator><!\[CDATA\[([\s\S]*?)\]\]><\/dc:creator>/) || itemXml.match(/<dc:creator>([\s\S]*?)<\/dc:creator>/);
    
    let pubTime = Date.now();
    if (pubDateMatch) {
      const d = new Date(pubDateMatch[1].trim());
      if (!isNaN(d.getTime())) pubTime = d.getTime();
    }
    
    let cover = '';
    if (descMatch) {
      const decodedDesc = decodeEntities(descMatch[1]);
      const imgMatch = decodedDesc.match(/<img[^>]+src="([^"]+)"/);
      if (imgMatch) cover = decodeEntities(imgMatch[1]);
    }
    
    const id = guidMatch ? guidMatch[1].trim() : (linkMatch ? linkMatch[1].trim() : '');
    
    items.push({
      id,
      title: titleMatch ? cleanHtmlText(titleMatch[1]) : '',
      link: linkMatch ? decodeEntities(linkMatch[1]).trim() : '',
      description: descMatch ? cleanHtmlText(descMatch[1]) : '',
      pubDate: pubTime,
      author: creatorMatch ? cleanHtmlText(creatorMatch[1]) : '',
      cover,
    });
  }
  
  return items;
}

const newsList = {
  async list(category: string, page: number, limit: number): Promise<NewsListResult> {
    const catMap: Record<string, string> = {
      'all': 'https://sspai.com/feed',
      'tech': 'https://sspai.com/feed',
      'app': 'https://sspai.com/feed',
      'life': 'https://sspai.com/feed',
    };
    const url = catMap[category] || catMap['all'];
    
    try {
      const resp = await httpFetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        },
      });
      const xml = resp.raw || String(resp.body || '');
      const items = parseRss(xml);
      const start = (page - 1) * limit;
      const pageItems = items.slice(start, start + limit);
      const news: NewsItem[] = pageItems.map((item, idx) => ({
        ...normalizeItem(item),
        hot: Math.max(0, 600 - idx * 6),
      }));
      return { news, hasMore: start + limit < items.length };
    } catch (e) {
      songloft.log.error('sspai list error: ' + (e as Error).message);
      return { news: [], hasMore: false };
    }
  },

  async categories(): Promise<CategoryItem[]> {
    return [
      { id: 'all', name: '全部', source: 'sspai' },
      { id: 'tech', name: '科技', source: 'sspai' },
      { id: 'app', name: '应用', source: 'sspai' },
      { id: 'life', name: '生活', source: 'sspai' },
    ];
  },
};

const newsDetail = {
  async detail(id: string): Promise<NewsDetailResult | null> {
    const url = normalizeUrl(id, id);
    try {
      const resp = await httpFetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
      });
      const raw = resp.raw || String(resp.body || '');
      const titleMatch = raw.match(/<h1[^>]*>([\s\S]*?)<\/h1>/);
      const contentMatch = raw.match(/<div[^>]*class="[^"]*article-content[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
      const content = contentMatch ? cleanHtmlText(contentMatch[1]) : '';
      return {
        news: {
          id,
          title: titleMatch ? cleanHtmlText(titleMatch[1]) : '',
          url,
          source: 'sspai',
          sourceName: '少数派',
          publishTime: Date.now(),
        },
        content: content.slice(0, 5000),
      };
    } catch (e) {
      songloft.log.error('sspai detail error: ' + (e as Error).message);
      return null;
    }
  },
};

const newsSearch = {
  async search(keyword: string, page: number, limit: number): Promise<NewsSearchResult> {
    try {
      const url = 'https://sspai.com/feed';
      const resp = await httpFetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
      });
      const xml = resp.raw || String(resp.body || '');
      const items = parseRss(xml);
      const kw = keyword.toLowerCase();
      const filtered = items.filter(item => 
        item.title.toLowerCase().includes(kw) || 
        item.description.toLowerCase().includes(kw)
      );
      const start = (page - 1) * limit;
      const news = filtered.slice(start, start + limit).map(normalizeItem);
      return { news, total: filtered.length };
    } catch (e) {
      songloft.log.error('sspai search error: ' + (e as Error).message);
      return { news: [], total: 0 };
    }
  },
};

const hotboard = {
  async boards() {
    return [{ id: 'hot', name: '少数派热榜', source: 'sspai' }];
  },
  async list(id: string, page: number, limit: number): Promise<NewsListResult> {
    try {
      const url = 'https://sspai.com/feed';
      const resp = await httpFetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
      });
      const xml = resp.raw || String(resp.body || '');
      const items = parseRss(xml);
      const start = (page - 1) * limit;
      const pageItems = items.slice(start, start + limit);
      const news: NewsItem[] = pageItems.map((item, idx) => ({
        ...normalizeItem(item),
        hot: Math.max(0, 7000 - idx * 120),
      }));
      return { news, hasMore: false };
    } catch (e) {
      songloft.log.error('sspai hotboard error: ' + (e as Error).message);
      return { news: [], hasMore: false };
    }
  },
};

const sspai: PlatformModule = {
  id: 'sspai',
  name: '少数派',
  newsList,
  newsDetail,
  newsSearch,
  hotboard,
};

export default sspai;
