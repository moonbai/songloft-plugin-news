import httpFetch from '../request';
import type { NewsItem, CategoryItem } from '../../types';
import type { NewsListResult, NewsDetailResult, NewsSearchResult, PlatformModule } from '../types';

/**
 * 解码常见 HTML 实体（含十进制/十六进制数字实体）。
 * IT之家 RSS 的 description 常是"双重实体编码 + 内联 vmark 标记"的 HTML，
 * 必须先解码再剥标签，否则 &lt;p...&gt; 会被前端 escapeHtml 显示成字面乱码。
 * &amp; 放在最后解码，避免 &amp;lt; 被错误地二次解码。
 */
function decodeEntities(text: string): string {
  const codePoint = (n: number): string => {
    try {
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
    } catch {
      return '';
    }
  };
  return String(text || '')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => codePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec) => codePoint(parseInt(dec, 10)))
    .replace(/&amp;/gi, '&');
}

/**
 * 将 IT之家的 HTML 片段清洗为纯文本：
 * 双重解码实体 → 去 HTML 标签 → 去残留的内联属性片段(如 data-vmark="..") → 折叠空白。
 */
function cleanHtmlText(text: string): string {
  let s = decodeEntities(String(text || ''));
  s = decodeEntities(s); // 处理双重编码
  s = s.replace(/<\/?[a-zA-Z][^>]*>/g, ' '); // 成对/不成对标签
  s = s.replace(/<[^>]*>/g, ' ');             // 残缺标签
  s = s.replace(/\b[a-zA-Z-]+="[^"]*"/g, ' '); // 残留双引号属性片段
  s = s.replace(/\b[a-zA-Z-]+='[^']*'/g, ' '); // 残留单引号属性片段
  s = s.replace(/\bimg\s+src\s*=\s*"?[^\s"'>]*/gi, ' '); // 截断的 <img src="... 残留
  s = s.replace(/[<>]/g, ' ');               // 截断标签残留的尖括号
  return s.replace(/\s+/g, ' ').trim();
}

function normalizeItem(item: any): NewsItem {
  return {
    id: String(item.id || item.guid || ''),
    title: cleanHtmlText(item.title || ''),
    url: String(item.url || item.link || ''),
    source: 'ithome',
    sourceName: 'IT之家',
    author: cleanHtmlText(item.author || item.source || ''),
    publishTime: Number(item.pubDate || item.publishTime || Date.now()),
    summary: cleanHtmlText(item.description || item.summary || ''),
    cover: String(item.cover || item.image || ''),
    hot: Number(item.hot || item.views || 0),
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
    const authorMatch = itemXml.match(/<author>([\s\S]*?)<\/author>/);
    
    let pubTime = Date.now();
    if (pubDateMatch) {
      const d = new Date(pubDateMatch[1].trim());
      if (!isNaN(d.getTime())) pubTime = d.getTime();
    }
    
    let cover = '';
    if (descMatch) {
      // 先解码实体，图片 src 常是 &lt;img src="..."&gt; 形式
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
      author: authorMatch ? cleanHtmlText(authorMatch[1]) : '',
      cover,
    });
  }
  
  return items;
}

const newsList = {
  async list(category: string, page: number, limit: number): Promise<NewsListResult> {
    const catMap: Record<string, string> = {
      'all': 'https://www.ithome.com/rss/',
      'news': 'https://www.ithome.com/rss/',
      'it': 'https://www.ithome.com/rss/',
      'mobile': 'https://www.ithome.com/rss/',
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
        hot: Math.max(0, 1000 - idx * 10),
      }));
      return { news, hasMore: start + limit < items.length };
    } catch (e) {
      songloft.log.error('ithome list error: ' + (e as Error).message);
      return { news: [], hasMore: false };
    }
  },

  async categories(): Promise<CategoryItem[]> {
    return [
      { id: 'all', name: '全部', source: 'ithome' },
      { id: 'news', name: '资讯', source: 'ithome' },
      { id: 'it', name: 'IT圈', source: 'ithome' },
    ];
  },
};

const newsDetail = {
  async detail(id: string): Promise<NewsDetailResult | null> {
    const url = id && id.startsWith('http') ? id : `https://www.ithome.com/0/${id}.htm`;
    try {
      const resp = await httpFetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
      });
      const raw = resp.raw || String(resp.body || '');
      const titleMatch = raw.match(/<h1[^>]*>([\s\S]*?)<\/h1>/);
      const contentMatch = raw.match(/<div[^>]*class="[^"]*post-content[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
      const content = contentMatch ? cleanHtmlText(contentMatch[1]) : '';
      return {
        news: {
          id,
          title: titleMatch ? cleanHtmlText(titleMatch[1]) : '',
          url,
          source: 'ithome',
          sourceName: 'IT之家',
          publishTime: Date.now(),
        },
        content: content.slice(0, 5000),
      };
    } catch (e) {
      songloft.log.error('ithome detail error: ' + (e as Error).message);
      return null;
    }
  },
};

const newsSearch = {
  async search(keyword: string, page: number, limit: number): Promise<NewsSearchResult> {
    try {
      const url = `https://www.ithome.com/rss/`;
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
      songloft.log.error('ithome search error: ' + (e as Error).message);
      return { news: [], total: 0 };
    }
  },
};

const hotboard = {
  async boards() {
    return [{ id: 'hot', name: 'IT之家热榜', source: 'ithome' }];
  },
  async list(id: string, page: number, limit: number): Promise<NewsListResult> {
    try {
      const url = 'https://www.ithome.com/rss/';
      const resp = await httpFetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
      });
      const xml = resp.raw || String(resp.body || '');
      const items = parseRss(xml);
      const start = (page - 1) * limit;
      const pageItems = items.slice(start, start + limit);
      const news: NewsItem[] = pageItems.map((item, idx) => ({
        ...normalizeItem(item),
        hot: Math.max(0, 10000 - idx * 200),
      }));
      return { news, hasMore: false };
    } catch (e) {
      songloft.log.error('ithome hotboard error: ' + (e as Error).message);
      return { news: [], hasMore: false };
    }
  },
};

const ithome: PlatformModule = {
  id: 'ithome',
  name: 'IT之家',
  newsList,
  newsDetail,
  newsSearch,
  hotboard,
};

export default ithome;
