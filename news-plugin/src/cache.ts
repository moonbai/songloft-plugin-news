// 当天缓存工具
// 需求：热榜/新闻列表/搜索结果在同一天内复用，避免每次切换 tab / 刷新都重新联网加载。
// 设计：
//   1. key 内嵌当天日期 YYYY-MM-DD（宿主本地时间），跨天自动失效，无需显式清理。
//   2. 持久化到 songloft.storage（官方 SDK 自动 JSON 序列化）。
//   3. 进程内 Map 作为 L1，命中则连 storage.get 都省掉。
//   4. 支持 forceRefresh=true 强制穿透缓存（前端下拉刷新用）。

const CACHE_PREFIX = 'dcache_v1'; // dcahce key 前缀，便于将来整体失效
const DAY_MS = 24 * 60 * 60 * 1000;

// L1 内存缓存：key -> { value, day }
const memCache = new Map<string, { value: unknown; day: string }>();

/** 取宿主本地日期 YYYY-MM-DD（UTC+8 语义由宿主时区决定，直接用 Date 的本地方法） */
function todayKey(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** 构造带日期的 storage key */
function buildKey(scope: string, params: string, day: string): string {
  return `${CACHE_PREFIX}:${scope}:${day}:${params}`;
}

interface CacheEnvelope<T> {
  day: string;
  savedAt: number;
  value: T;
}

/**
 * 读取当天缓存；未命中（或 forceRefresh）则调用 producer 生成并写回。
 * storage 读写异常一律降级为「直接调用 producer」，绝不影响主流程。
 */
export async function cachedToday<T>(
  scope: string,
  params: string,
  producer: () => Promise<T>,
  forceRefresh = false,
): Promise<T> {
  const day = todayKey();
  const memKey = buildKey(scope, params, day);

  // L1：内存命中
  if (!forceRefresh) {
    const hit = memCache.get(memKey);
    if (hit && hit.day === day) {
      return hit.value as T;
    }
  }

  // L2：storage 命中
  if (!forceRefresh) {
    try {
      const raw = await songloft.storage.get(memKey);
      if (raw !== null && raw !== undefined) {
        const env = (typeof raw === 'string' ? JSON.parse(raw) : raw) as CacheEnvelope<T>;
        if (env && env.day === day && env.value !== undefined) {
          memCache.set(memKey, { value: env.value, day });
          return env.value;
        }
      }
    } catch (e) {
      songloft.log.warn(`[cache] L2 read failed (${scope}): ` + (e as Error).message);
    }
  }

  // Miss：生成并写回
  const value = await producer();
  memCache.set(memKey, { value, day });
  try {
    const env: CacheEnvelope<T> = { day, savedAt: Date.now(), value };
    await songloft.storage.set(memKey, env);
  } catch (e) {
    songloft.log.warn(`[cache] write failed (${scope}): ` + (e as Error).message);
  }
  return value;
}

/**
 * 主动清理非当天的旧缓存条目（可选，onInit 调用）。
 * 因为 key 带日期，不清理也不会读到过期数据，只是占空间；按 scope 兜底清理。
 */
export async function pruneStaleCache(maxAgeDays = 7): Promise<number> {
  let removed = 0;
  try {
    const keys = await songloft.storage.keys();
    const now = Date.now();
    for (const key of keys) {
      if (!key.startsWith(CACHE_PREFIX + ':')) continue;
      // key 形如 dcache_v1:scope:YYYY-MM-DD:params
      const parts = key.split(':');
      const dayStr = parts[2];
      if (!dayStr) continue;
      const ts = Date.parse(dayStr + 'T00:00:00');
      if (!isNaN(ts) && now - ts > maxAgeDays * DAY_MS) {
        await songloft.storage.delete(key);
        memCache.delete(key);
        removed++;
      }
    }
  } catch (e) {
    songloft.log.warn('[cache] prune failed: ' + (e as Error).message);
  }
  return removed;
}
