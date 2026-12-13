# 更新日志

## v1.3.28 (未发布，本地改动)

### 在线听新闻改造（内置页面 + 宿主原生播放器双载体）

#### 后端
- **TTS 双通道**：优先 Edge TTS 兼容 HTTP 服务（OpenAI 风格 `/v1/audio/speech`），任一镜像超时、返回 HTML 或抛错时自动回落百度翻译 TTS；长文按句切段合成后拼接 MP3，保留 LRU 缓存。
- **全文朗读**：`/api/player/resolve` 先拉详情补正文，朗读文本由统一的 `buildReadableText` 组装（标题、来源、时间、摘要、正文），清洗 HTML/实体/链接/图片文件名，截断到 5000 字。
- **宿主曲目**：`songloft.songs.create` 入参与宿主搜索结果 `source_data` 均携带完整朗读文本、标题、封面、时长；TTS 新闻不再被过滤，可直接加入宿主歌单播放。
- **播放列表**：本地播放列表项保存正文与朗读文本，队列连读无需再次请求详情；可播放平台补齐到全部 11 个内置源。

#### 前端
- 在线 TTS 为主路径，浏览器 `speechSynthesis` 仅作可选兜底（默认关闭，避免 WebView 无语音包时空等）。
- 播放器支持队列连读、暂停/恢复、上下首；`collectItemFromEl` 补齐封面、正文、时长字段。
- 设置页提供 Edge 中文音色选择（晓晓 / 云希 / 云扬 / 晓伊），语速、音调、音量沿用。

#### 备注
- QuickJS 无 WebSocket 全局，Edge 通道只走 HTTP；公开镜像受限流影响，全部不可用时百度兜底保证可用。
- 改动仅在本地源码完成，未推送远程；构建产物见 `dist/news.jsplugin.zip`。

## v1.4.0 (2026-07-21)

### 重大修复 - 全面解决播放问题

#### 核心问题
- **所有新闻都不能播放**：由于所有新闻源都是文字源，且 Flutter WebView 可能不支持 speechSynthesis API，导致 TTS 朗读完全失效

#### 解决方案 - 集成 Edge TTS（微软在线 TTS）

##### 前端 (app.js)
- 新增 `EdgeTTSClient` 类：通过 WebSocket 连接微软 Edge TTS 服务，生成高质量中文语音
- **双重 TTS 策略**：优先使用浏览器原生 speechSynthesis，失败时自动降级到 Edge TTS
- 支持语音参数配置：语速、音调、音量同步应用到 Edge TTS
- 自动清理 Blob URL，避免内存泄漏

##### 后端
- 新增 `src/player/edgeTts.ts`：Edge TTS 后端客户端，支持 WebSocket 通信和音频缓存
- 新增 `GET /api/player/tts-stream`：TTS 音频流接口，实时生成 MP3 音频并返回
- 支持 LRU 缓存（最多 20 条），避免重复生成相同文本的音频

##### 宿主原生播放器支持
- **`hostMusicUrlHandler`**：TTS 新闻不再报错，而是返回插件内 TTS 音频流 URL
- **`newsToSongInput`**：TTS 新闻的 url 字段指向 `/api/player/tts-stream`，通过 `songloft.songs.create` 创建的歌曲可直接播放
- **fallbackSearch**：支持按标题在各平台搜索 TTS 新闻作为备选

##### 其他改进
- TTS 文本长度限制从 200 字提升到 500 字，播放更完整
- 估算时长最少 10 秒，避免过短导致显示异常
- 批量导入歌单时不再过滤无音频的新闻（TTS 新闻现在也能播放）

## v1.3.4 (2026-07-18)

### 新增 - 接入宿主原生歌曲库（方案 A）

#### 后端
- **plugin.json** 新增 `songs.write` 权限
- **POST /api/player/register-song**：单条新闻音频注册为宿主 Song（自动去重，dedupKey=`{source}:{id}`）
- **POST /api/player/register-batch**：批量注册可播放新闻，自动跳过无 audioUrl 的条目
