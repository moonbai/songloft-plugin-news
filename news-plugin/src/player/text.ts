// 朗读文本清洗与组装（后端 + 宿主曲目 + 前端共用同一套规则）
//
// 历史问题：TTS 文本只取标题 + 摘要、截断 500 字，且不去除图片链接、实体符号。
// 这里统一提供清洗函数和"朗读脚本 → 纯文本"的组装函数，保证：
//   1. 宿主歌曲 source_data 携带的朗读文本与内置页面朗读一致；
//   2. 超长正文受控截断，避免单次 TTS 请求超过接口安全长度；
//   3. 不依赖 NewsItem 上的原始 HTML 字段。

import type { NewsItem } from '../types';
import { buildTtsScript } from './tts';

/** 朗读文本总长度上限（字符），分段合成时再按 chunk 切 */
export const TTS_TEXT_LIMIT = 5000;

/**
 * 清洗一段待朗读文本：
 * 去 HTML 标签、HTML 实体、图片/附件文件名、链接 URL、连续空白。
 */
export function cleanPlainText(text: string): string {
  return String(text || '')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&[a-z#0-9]+;/gi, ' ')
    .replace(/https?:\/\/[^\s<"'）)]+/gi, '')
    .replace(/[a-zA-Z0-9_\-]+\.(?:jpg|jpeg|png|gif|webp|svg|bmp)/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 由新闻元数据组装完整朗读纯文本（标题、来源、时间、摘要、正文）。
 * content 可选；缺省时退回摘要。
 * 返回值已截断到 TTS_TEXT_LIMIT。
 */
export function buildReadableText(news: NewsItem, content?: string): string {
  const segments = buildTtsScript(news, content);
  const parts: string[] = [];
  for (const seg of segments) {
    if (seg.type === 'pause') continue;
    const text = cleanPlainText(seg.text);
    if (text) parts.push(text);
  }
  return parts.join('。').slice(0, TTS_TEXT_LIMIT);
}

/** 估算朗读时长（秒），中文约 240 字/分钟 */
export function estimateDuration(text: string, rate = 1.0): number {
  const wordsPerMin = 240 * Math.max(0.2, rate || 1.0);
  return Math.max(10, Math.ceil((text.length / wordsPerMin) * 60));
}
