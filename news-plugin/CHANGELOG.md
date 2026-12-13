# 更新日志

## v1.3.36 (2026-12-13)

### 少数派乱码/404 + 返回跳首页 + 搜索超时根治 + 头条热榜恢复
- **少数派乱码与 404**：其 feed description 含 `&lt;a href=&#34;...` 实体编码 HTML，旧解析只去真标签不解码，残留被前端转义成乱码。复用实体解码+HTML 清洗处理标题/摘要/正文；同时规范化详情 URL（从 `/post/数字` 提取稳定 id，兼容相对路径/完整 URL），修复点击 404。
- **点击新闻返回跳首页**：tab 状态改用 sessionStorage 持久化，宿主 WebView 从新闻页返回重载插件时恢复到原 tab；详情弹窗配合 history.pushState + popstate，返回键先关闭弹窗而非退出页面。
- **搜索 "signal is aborted without reason" 根治**：根因是 11 平台聚合时某个平台请求卡住，把整轮拖过前端 60s 超时。给每个平台搜索加 25s 软超时（到点返回空数组），Promise.all 保证在时限内完成，后端稳定先于前端超时响应。
- **今日头条热榜恢复**：旧 `list/feed` 接口返回空，改用实测可用的 `hot-event/hot-board` 热榜接口作为回退。

## v1.3.35 (2026-12-13)

### 热榜界面适配 + 搜索超时 + IT之家乱码修复
- **热榜/列表溢出屏幕**：修复 Grid `minmax(300px,1fr)` 在窄 WebView 撑破容器的问题，改用 `minmax(min(300px,100%),1fr)`；卡片加 `min-width:0; overflow:hidden`；`.news-meta` 允许换行、长标题/摘要 `overflow-wrap:anywhere` 断词；body 加 `overflow-x:hidden` 兜底。手机端同步加固单列布局与触控目标。
- **搜索 "Failed to fetch"**：根因是搜索聚合 11 平台耗时常超前端默认 20s 超时，abort 后 fetch 抛错。搜索请求单独放宽到 60s，并将超时错误改为友好提示。
- **IT之家新闻乱码**：其 RSS description 是双重 HTML 实体编码 + 内联 `data-vmark` 标记的 HTML，旧解析只去真标签、不解码实体，残留 `&lt;p...&gt;` 被前端转义成字面乱码。解析层新增实体解码 + HTML 清洗（去标签/属性片段/截断 img），标题、摘要、正文统一处理。

## v1.3.34 (2026-12-13)

### 修复 TTS "not a function" 错误
- **根因**：SDK 的 router 以普通函数方式调用 handler（`handler(req, params)`），不绑定 `this`。而 `ttsStream` / `ttsPrepare` 里用了 `this._ttsConfig(...)`，运行时 `this` 为 undefined，导致 `TTS generation failed: this._ttsConfig is not a function`。
- **修复**：将 `_ttsConfig` 提取为模块级函数 `resolveTtsConfig`，两处调用改为直接调用，彻底移除 handler 中的 `this` 依赖。

## v1.3.33 (2026-12-13)

### 当天缓存 + 添加歌单修复 + 新闻自动加载

#### 当天缓存（避免重复联网加载）
- **持久化当天缓存**：新增 `src/cache.ts`，基于 `songloft.storage` + 内存 L1 的按天缓存（key 内嵌 `YYYY-MM-DD`，跨天自动失效）。聚合热榜、单源热榜、新闻列表、跨平台搜索结果同一天内直接复用，不再每次切换都重新拉取。
- **强制刷新**：相关接口支持 `refresh=1` 穿透缓存，前端"加载"按钮与手动操作可拉最新数据。
- onInit 后台清理 7 天前旧缓存，避免占用空间。

#### 修复"加入歌单无效"
- **类型不兼容根因**：`songs.create` 产出的是 `remote` 歌曲，加入 `radio` 类型歌单会被宿主计入 skipped。现统一改为创建/复用 `normal` 类型「新闻资讯」歌单。
- **歌单校验**：传入的 playlistId 先用 `getById` 校验，失效则自动回退到 normal 歌单，不再向不存在或硬编码 id=2 的歌单添加。
- **前端默认歌单**：`loadPlaylists` 自动选中 normal 歌单，radio 歌单加标注提示；`/api/playlists` 返回全部歌单并把 normal 排前。
- **如实反馈**：addSongs 一首都没加进时返回明确错误码，前端不再误报"已加入"，并区分"类型不兼容被跳过"。

#### 新闻 tab / 切换源自动加载
- 进入"新闻"tab 自动加载当前源+分类的列表；切换源、切换分类均自动重新加载，无需手点"加载"按钮。
- 修复 `loadNewsPanel` 每次进 tab 重复绑定 change 监听器导致多次触发的问题（改用 onchange 覆盖）。

## v1.3.32 (2026-12-13)

### 音箱播放支持 + 手机端显示优化

#### 音频真实流（打通音箱 / 原生播放器）
- **落盘 + 可播放 URL**：TTS 合成的 MP3 写入插件 data 目录（`fs` 权限），用 `songloft.plugin.getFileUrl()` 生成带 token 的真实 `audio/mpeg` URL，支持 Range 与缓存；宿主原生播放器、蓝牙音箱、DLNA/投屏均可直接拉流播放，不再是只有内置页能解码的 base64 文本。
- **短 ID 缓存**：以 `crypto.md5(文本+音色参数)` 作文件名，URL 不再塞入整段朗读长文本，避免超长 URL。
- **tts-prepare 接口**：`POST /api/player/tts-prepare` 预生成并返回可播放 URL；`/api/player/tts-stream` 默认 302 跳真实音频，`format=base64` 保留旧前端兼容。
- **宿主播放解析**：`/api/music/url` 的 TTS 分支改为直接返回落盘后的真实音频 URL，失败时回退 302 接口。

#### 手机端显示优化
- 顶部标签横向滚动、工具栏控件加大触控目标（≥40px）、新闻列表窄屏单列。
- 设置项窄屏上下排列、分类标签横滑、弹窗贴近屏幕、底部播放器两行重排。
- viewport 增加 `viewport-fit=cover`，页面底部预留播放器高度避免遮挡。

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
- 本版由源码正式提交后 CI 自动构建发布。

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
- 复用官方 `songloft.songs.create()`，返回 songId + 可播放 URL

#### 前端
- 新闻列表项新增「⭐ 加入歌单」按钮（仅有音频的新闻显示）
- 播放列表面板同步支持「加入歌单」操作
- 注册中显示 loading 状态，成功后置为「✓ 已加入歌单」
- 按钮配色：橙色（warning）区分于播放/朗读/添加按钮

#### TTS 浏览器兼容性优化
- 新增 `_ttsAvailable()` / `_waitForVoices()` 检测浏览器 TTS 能力
  （部分 WebView 有 SpeechSynthesis API 但无可用语音）
- 播放决策：无 TTS 时自动降级到音频播放或提示查看正文
- UI 自适应：不支持 TTS 时不渲染朗读按钮，避免误导
- 统一 `_playTts` / `_loadTtsConfig` / `_saveTtsConfig` 使用 `api()`

## v1.3.0 (2026-07-18)

### 重大重构 - 对齐官方 SDK

#### 改进
- **改用官方 @songloft/plugin-sdk**：删除本地 SDK 副本（src/@songloft/plugin-sdk/）和手写 globals.d.ts，统一使用官方 SDK 提供的 `createRouter` / `jsonResponse` / `parseQuery` 和全局类型声明
- **去掉 storage 双重序列化**：`songloft.storage` 已自动 JSON 序列化，移除手写 `JSON.stringify`/`JSON.parse`，直接存取对象（player/storage.ts、source/storage.ts）
- **crypto 签名对齐官方**：子 VM 的 `aesEncrypt` / `aesDecrypt` 参数顺序从 `(data, key, iv, mode)` 改为官方的 `(buffer, mode, key, iv)`，新增 `sha1` / `sha256Bytes` / `rc4` 方法
- **HTTP 请求类型修正**：所有 handler 去掉 `req as any`，使用官方 `HTTPRequest` 类型；`req.query` 是原始字符串，统一用 `parseQuery` 解析
- **生命周期修复**：`onInit` 中用 `void sourceManager.loadAllEnabled().catch(...)` 替代 `setTimeout(..., 100)`，避免阻塞初始化
- **日志调用修正**：官方 `log.error` 只接受单个 string 参数，所有 `log.error('msg:', e)` 改为 `log.error('msg: ' + e.message)`

#### 新增
- **聚合热搜 TTL 缓存**：抽取到独立 aggregate.ts 模块，60s 缓存避免每次请求全量抓取 9 个平台
- **URL 导入安全防护**：source/manager.ts 仅允许 https://，禁止 localhost / 内网地址 / .local 域名（防 SSRF）
- **ZIP DEFLATE 支持**：source/parser.ts 使用宿主 `__go_raw_inflate` 解压 DEFLATE 压缩的 ZIP 条目，并加 50MB zip-bomb 防护
- **前端 API 桥接**：app.js 优先使用宿主 `window.SongloftPlugin`（自动带 access_token + 503 重试），无宿主时回退裸 fetch
- **CSS 主题适配**：style.css 使用 `--md-*` 宿主主题变量，自动适配亮/暗主题

#### 清理
- 删除 runtime.ts 中的死代码（空 handleEvent 方法、重复的 parseScriptMetadata 函数）
- 业务 helper（parseJsonBody、successResponse 等）从 SDK 副本迁移到 utils/http.ts

## v1.2.3 (2026-07-18)

### 修复
- **聚合热搜显示**：修复聚合模式下前端渲染逻辑，正确处理后端 `{ news: [...], bySource: [...] }` 返回格式
- **来源名称显示**：聚合热搜结果添加 `sourceName` / `sourceNames` 字段，显示多来源名称

### 新增
- **脚本示例**：脚本管理界面添加可折叠的自定义解析脚本示例模板

## v1.2.2 (2026-07-18)

### 新增
- **聚合热搜去重+归一化排序**：跨平台标题去重（归一化标题后比较，相同话题合并），平台内热度归一化（各平台 hot 值除以该平台最大值得到 0-100 的 hotLevel），多平台加成（同一话题在 N 个平台同时上榜，热度乘以 (1 + 0.15*(N-1))）

### 改进
- **聚合热搜恢复多平台**：从单数据源（百度）恢复为全部 9 个平台并行聚合
- **仓库独立**：仓库仅保留新闻资讯插件，仓库名改为 songloft-plugin-news
- **README 重写**：更新为单插件仓库的说明文档
- **CI 优化**：Release 名称和说明更新为单插件命名

## v1.2.1 (2026-07-17)

### 修复
- **聚合热榜为空**：修复聚合热榜接口错误调用 `newsList.list('hot')` 导致数据为空的问题，改用 `hotboard.list` 直接获取热榜数据
- **可用平台调整**：聚合热榜改为只包含已验证可用的平台（百度热搜、知乎热榜、网易头条）

## v1.2.0 (2026-07-17)

### 修复
- **知乎热榜**：改用 `api.zhihu.com/topstory/hot-list` 接口（无需认证），返回 30 条热榜数据
- **网易新闻热榜**：修复 JSONP 解析，改用 `3g.163.com` 移动端接口，返回 10 条头条新闻
- **搜索功能**：改为从百度/知乎/网易热榜数据中做本地关键词过滤（标题、摘要、作者三个维度）

### 说明
- 微博、36氪、今日头条、澎湃等平台因反爬/认证限制暂时不可用
- 可用数据源：百度热搜（51条）、知乎热榜（30条）、网易头条（10条）

## v1.1.1 (2026-07-17)

### 修复
- **搜索 400 错误**：修复前端 `api()` 函数双重 JSON.stringify 导致请求体解析失败的问题

## v1.1.0 (2026-07-17)

### 修复
- **401 Unauthorized**：在 plugin.json 中添加 `publicPaths: ["/api"]`，绕过宿主全局 JWT 认证

### 前端
- GET 请求不再设置 `Content-Type`，避免触发预检请求

## v1.0.9 (2026-07-17)

### 修复
- **初始化解耦**：router 创建不再依赖 storage 初始化，storage 失败不影响核心功能
- **懒加载兜底**：onHTTPRequest 在 router 为空时同步创建，防止 onInit 未完成时所有请求失败
- **body 类型兼容**：parseJsonBody 同时处理 string 和 Uint8Array，兼容 QuickJS 宿主可能的 body 格式

## v1.0.8 (2026-07-17)

### 修复
- 查询参数解析兼容字符串和对象格式
- Headers 兼容 forEach 和 entries 两种遍历方式
- 修复 onInit 竞态条件，确保初始化完成后再处理请求
- 添加默认 User-Agent 请求头

## v1.0.0 ~ v1.0.7

- 初始版本发布
- 基础新闻聚合功能
- 多平台热榜支持
- 音频播放和 TTS 支持
