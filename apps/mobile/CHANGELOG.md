# Changelog

项目的所有显著更改都将记录在这个文件中。

项目的 CHANGELOG 格式符合 [Keep a Changelog]，
且版本号遵循 [Semantic Versioning]。 ~~(然而，事实上遵循的是 [Pride Versioning])~~

## [2.10.2] - 2026-12-28

### Added

- 播放条支持上滑展开全屏播放器、下滑收起，封面和标题跟随手势移动
- 从音乐库打开本地歌单、收藏夹、合集或分 P 视频时，封面和标题会从列表平滑过渡到详情页，返回时回到原位
- 歌单详情页的头部随滚动折叠或展开，松手后自动吸附。平板上支持双栏布局
- 已创建的动态合并歌单支持继续添加源歌单（#435）
- 音乐库「播放列表」的 + 菜单新增「同步全部歌单」：依次同步所有来自 Bilibili 的歌单并显示进度，可随时停止；断网或被 Bilibili 限制请求时会自动停下（#407）
- 设置 → 歌词新增「歌词页保持常亮」，播放音乐时查看歌词可保持屏幕常亮，默认关闭，可独立于沉浸式歌词使用

### Changed

- 本地歌单的排序、搜索和播放队列生成改由 SQLite 处理，减少大歌单操作时的等待。Android 使用 ICU 处理中文标题排序
- 播放条和全屏播放器共用封面与播放进度，提前布局播放控件，减少展开后等待控件、流体背景和频谱出现的时间
- 减少歌单头部、续播卡片和播放控件在播放进度变化时的重复渲染
- 升级至 Expo SDK 59、React Native 0.89 和 Reanimated 4.9
- 热更新下载完成后不再弹出重启提示，下次启动时自动生效
- 优化本地歌单的多选、搜索、定位和拖拽交互，减少无关歌曲行的重渲染，改善长列表滚动和批量操作的流畅度
- 优化应用启动流程，数据库已是最新状态时跳过完整迁移流程
- 启动时仅为查询错误处理加载 WebDAV 错误类型，避免提前加载整个客户端
- 优化播放页（含歌词页）流体背景的渲染性能：降低着色器渲染分辨率和配色过渡时的重绘频率，保持原有过渡时长与流动效果
- 优化播放页渲染性能：减少切歌时的无关重渲染，提前提取下一首封面的配色，并避免非播客模式下章节与字幕数据随切歌重复计算
- 减少首页、音乐库、历史记录、设置等页面以及本地歌单对当前曲目完整信息的订阅，仅跟随「是否有当前曲目」变化，降低切歌时的界面重渲染
- 优化播放器过渡面板的展开和切歌流畅度：播放头独立订阅进度，合并混音波形画布，按单曲查询并预取下一首信息，避免拉取整个播放队列
- 优化播放器「更多」菜单的打开和切歌流畅度：隔离菜单显示状态避免播放页整页重渲染，首次打开后保留菜单内容，并减少菜单条目对当前歌曲信息的订阅

### Fixed

- 修复歌单长标题在过渡结束时突然换行，以及返回音乐库时封面短暂遮住播放条的问题
- 修复进入歌单后悬浮播放条阴影消失、沉浸式播放条位置轻微跳动的问题
- 修复「我的」听歌统计数字被截断，以及打开「全部统计」时累计听歌时长长时间空白或跳过滚动动画的问题
- 修复 Android 播放器「更多」菜单底部阴影被截断的问题
- 修复 Android 模拟器上智能过渡和全曲分析在初始化 LiteRT 时因 XNNPACK 触发 SIGILL 崩溃的问题
- 修复开启「展开分 P」时，被 Bilibili 限制请求的视频会以未展开的状态存下来、之后同步也不再展开的问题；现在会提示同步失败，收藏夹保持原样（#455）
- 修复共享歌单中部分歌曲因缺少歌手信息而无法播放的问题，播放时会按需补全歌手信息

## [2.10.1] - 2026-12-19

### Added

- 新增「沉浸式歌词」，单栏歌词页 5 秒无操作后自动隐藏标题栏、播放控件和系统栏，轻触屏幕即可恢复。默认开启，可在设置 → 歌词中关闭（#438）
- 定时关闭新增「播完当前曲目后再停止」选项，开启后，倒计时结束时正在播放的曲目会播完再停止（#436）
- 编辑歌词时支持从文件分别导入主歌词、翻译和罗马音。导入主歌词时会自动拆分相同时间戳下的翻译，并保留逐字时间标记（#394）

### Changed

- 更新 Android 智能过渡模型
- 自行构建的版本默认关闭官方安装包更新检查和官方热更新（#452）
- 优化本地歌单中「定位当前播放歌曲」按钮的显示判断，减少切歌时的数据库查询

### Fixed

- 修复 iOS 版 2.10.0 中音质选择功能缺失的问题（#452）
- 修复应用热更新或修改数据分享设置后重启时，音乐库偶发查询失败的问题
- 修复恢复备份时可能打开空数据库的问题，兼容尚无歌单同步队列的旧数据库
- 修复应用导航尚未就绪时打开弹窗可能报错的问题，包括退出 Bilibili 账号时的确认弹窗
- 修复部分设备重启后热更新仍未生效的问题（Android 和 iOS）

## [2.10.0] - 2026-12-13

### Added

- 新增「智能过渡」（仅 Android，实验性，默认关闭）：自动切歌时按节拍、人声和响度选择交叉淡化、淡出再切、对拍混音或回声收尾，并后台分析整首歌；另有过渡提示、调试页、过渡后评价和「完全绕过混音器」开关。单曲循环和倍速播放时不生效（#440、#441、#443、#444、#445、#449）
- 设置 → 存储新增音乐缓存统计页（仅 Android）：查看缓存占用、命中率、读取来源与淘汰情况，并提示可能的缓存颠簸
- iOS 支持音质选择：可选省流 64k / 标准 132k / 高品 192k / Hi-Res 无损 / 杜比全景声，Hi-Res 和杜比需要大会员。设置默认音质后对所有歌曲生效，正在播放的歌会立刻切换；所选音质不可用时自动降到能用的最高档，开着频谱时只改默认音质，下一首起生效（#416）
- 搜索结果支持修改关键词，并可从搜索历史回填（#431）
- 网络错误提示改为更友好的文案，并支持手动关闭
- 热更新下载完成后提示用户重启生效

### Changed

- 音频输出改为浮点处理，浮点输出下也能正常倍速播放（#439）
- 升级后清理一次 2.8.2 留下的旧在线播放缓存（仅 Android），提示彻底重启应用，已下载的音乐不受影响（#425、#426）

### Fixed

- 修复逐字歌词偶发向后跳动，现在按墙钟时间平滑推进
- 修复播放页已播时间偶发回退一秒（#427）
- 修复升级前遗留的播放缓存和未完成下载被续写，导致播放出错；现在会清掉后重新取流（#425）
- 修复手动搜索歌词弹窗的状态管理与失败反馈（#428）
- 校验网易云与 QQ 音乐搜索响应结构，单个来源异常时只失败对应来源，不再丢失整批结果（#429）
- 歌词获取失败时给出明确提示，离线时立即失败而不是一直挂起（#430）

## [2.9.0] - 2026-12-02

### Added

- 新增音质选择（仅 Android）：可选省流 64k / 标准 132k / 高品 192k / Hi-Res 无损 / 杜比全景声，Hi-Res 和杜比需要大会员。在播放设置或播放器菜单中设置默认音质，对所有歌曲生效，正在播放的歌会立刻切换（已下载的歌按下载时的音质播放，不受影响）；音质面板显示这首歌实际播放的音质和各档预估大小，所选音质不可用时自动降到能用的最高档（#413）
- 杜比全景声会检测设备能力：设备不支持时该选项不可选
- 已下载的歌曲显示下载时的实际音质，下载按当时的默认音质进行
- 新增 10 段均衡器（仅 Android，设置 → 播放设置 → 均衡器）：可调 10 个频段增益与前置增益，内置 8 套预设，支持另存自定义预设、改名、覆盖、删除（#415）
- 新增 Apple Music 风格歌词（仅 Android，默认开启，可在设置 → 歌词中关闭）：用 Jetpack Compose 原生绘制，支持逐行弹簧滚动、按距离模糊、逐字渐变高亮、长音强调和间奏呼吸点，并支持从右到左书写的歌词
- 新增播放状态页（仅 Android，播放器「更多」菜单进入），替换原来的音频调试页：按「来源 → 解码 → 处理 → 输出 → 设备」展示当前的信号链，包括实际音质、解码路径（直通 / 系统解码 / FFmpeg 软解）、响度均衡、均衡器、倍速、设备杜比支持情况，以及缓冲、带宽、欠载等运行状况和异常提醒（#417、#419）
- 新增年度听歌报告：到开放时间后在首页显示横幅入口（#423）
- 多 P 视频页和从多 P 视频同步来的本地歌单新增续播卡片：显示上次听到的分 P 和标题，点击从这一 P 接着播放（上次已听完则续下一 P），并定位到该分 P；正在播放时显示「正在播放」（#400）
- 页面、弹窗、播放器歌词 / 字幕 / 评论出错时只影响出错的部分，不再整个应用白屏；出错界面可以复制错误信息并跳转 GitHub 反馈（#421）
- 「未找到 [mp] 收藏夹」的提示增加刷新按钮
- iOS 新增深色主屏图标

### Changed

- 响度均衡（Android）改为直接处理音频数据：偏轻的歌也会被提升到目标响度（按真峰值留余量，不会削波），增益在切歌的那一刻精确切换，不再在每首歌开头从静音淡入
- 响度均衡和均衡器共用同一条处理链，改为浮点运算，输出前加限幅与抖动，支持 24 / 32 位整数 PCM
- 均衡器开关立即生效；正在以直通（含杜比）方式播放的音轨，要从下一首开始才会经过均衡器
- 开启响度均衡或均衡器时，杜比音轨仍可直通播放（直通时不做这两项处理），直通时不显示频谱
- Android 不再使用音频 offload 播放，移除播放设置中的「尝试使用 offload 播放」开关。offload 在部分设备上会导致无声等问题，且频谱和响度均衡都需要处理 PCM，无法与 offload 同时使用
- 导出 Hi-Res 无损下载时导出为 .flac，其余仍为 .m4a；写入标签改用 TagLib
- 播放器菜单最高只占屏幕的 60%，菜单项多时在菜单内滚动，不再几乎撑满屏幕
- 数据库访问改为异步，事务真正原子执行（出错整体回滚）；后台网络抖动时不再重查本地数据，减少 JS 线程卡顿（#424）
- 歌单加载更快：元数据合并为一次查询，下载状态按分块查询，翻页不再全量重查
- APK 内压缩原生库，arm64 安装包从约 92 MB 减小到约 58 MB

### Fixed

- 修复打开或关闭播放器菜单时频谱闪一下、歌词重新定位
- 修复播放服务连接失败后播放控制无响应：现在会自动重连，仍失败时提示重启应用
- 修复短暂缓冲时播放按钮闪烁
- 修复不同音质 / 来源的音频流可能写进同一份播放缓存，导致播放出错；缓存对不上时自动恢复（#418）
- 修复在搜索框直接输入 BV 号时，BV 号被转成小写导致查询失败
- 修复外部歌单匹配时分区黑名单与优先分区不生效
- 修复没有 [mp] 收藏夹时「分 p」分类一直加载（#410）
- 修复同时添加同一首歌时可能因唯一约束报错
- 修复导出 Hi-Res / 杜比音轨或部分 AAC 下载时，标题、歌手、封面等元数据写入失败
- 修复弹窗内容超出屏幕高度（如横屏）时底部按钮被裁掉，现在可以滚动
- 修复 Android 上播放队列最后一首歌播完时没有记录播放历史
- 修复 iOS 上播放中途开启频谱要到下一首才生效
- 修复 iOS 上长按保存收款码报错（#412）

## [2.8.2] 热更新 - 2026-11-24

### Added

- 歌单支持按标题、作者、时长排序（正序 / 倒序），每个歌单单独记住；只改变显示与播放顺序，不影响手动拖拽的顺序（#389）

### Changed

- 歌单菜单中的「排序」改名为「手动调整顺序」

## [2.8.2] 热更新 - 2026-11-24

### Changed

- 歌单分页加载时不再重复查询歌单类型

### Fixed

- 修复播放队列中切歌后点回原曲目无反应

## [2.8.2] 热更新 - 2026-11-19

### Changed

- Android 音频 offload 改为默认关闭的实验选项（设置 → 播放设置中开启，需要关闭音频频谱），已开启的设备会在更新后关闭一次；开启频谱不再弹窗确认

## [2.8.2] 热更新 - 2026-11-18

### Changed

- 调大 Sentry 发送队列与离线缓存上限
- Sentry release 固定跟随原生包，热更新改用 `app.ota.*` 属性区分

### Fixed

- 修复手动搜索歌词时报 No QueryClient set

## [2.8.2] - 2026-11-18

### Added

- 初步支持 iOS：可以在 iPhone 上登录、播放和下载
- 新增在 Linux 上构建 iOS 版的脚本，没有 Mac 也能自己构建
- 支持 Android TV / 机顶盒遥控器操作，可以从 Android TV 桌面直接启动
- 播客模式支持 B 站字幕：播放时高亮当前字幕，并提供独立的阅读页，支持搜索与导出
- 适配平板与大屏：宽屏下用侧边导航栏替代底部标签栏，播放器、歌单详情、设置等页面改为左右分栏
- 新增音频调试页（设置 → 通用 → 开发者 → 音频调试），可以查看音频格式、解码器、音频输出与 offload 状态
- 性能页新增「启动图消失」耗时（仅冷启动）
- 关于页新增「第三方组件许可」页面：构建时用 react-native-legal 和 AboutLibraries 汇总 JS 与原生依赖的许可证
- 通过 Sentry metrics 上报应用启动耗时
- 原生侧记录 `playback.wait_for_audio` 起播 trace（取地址、连 CDN、解码等阶段）与 B 站接口请求的 span
- 冷启动 trace 拆出 `app.startup.*` 各阶段 span
- ANR 附带全部线程调用栈并对主线程采样；OOM 附带内存占用与播放队列大小
- 新增移动端 e2e 回归测试流程，并为关键控件补充 testID
- 新增后台功耗测量脚本与报告
- 新增 `anti-slop` 与 `structured-log-event` lint 规则

### Changed

- 优化墨水屏模式
- 优化小屏设备上的页面布局
- 优化流光背景的取色，减少切歌时的颜色突变
- 播客模式的主控制按钮改为快进 / 快退 15 秒；字幕入口改为首次进入时提示一次
- 底部导航栏改用原生标签栏
- 降低后台播放耗电：关闭频谱时启用音频 offload，其余情况改用内置 FFmpeg 解码；熄屏后停止频谱、摇一摇和进度推送，并降低歌词刷新频率
- 频谱改用播放器自身的音频数据计算，不再需要麦克风权限，并与声音保持同步
- 优化冷启动：修复 Galeria 未使用 Expo 编译插件导致注册慢，`CachedUriManager` 改在 IO 线程初始化，Tab 页、音乐库分页与菜单延迟挂载，歌词服务按需加载，启动附带任务延后到首屏可交互后
- 重构 Sentry trace：业务流程显式传递 parent span，React Query 的 query / mutation 全部接入，traces 采样率调整为 1
- 统一 JS 与原生的结构化日志，带限流与上报前脱敏；第三方 Logcat 只采集 WARN 及以上，播放器状态变化日志降为 debug
- 关闭「分享数据」后立即停止上报，包括 breadcrumb、指标与原生自动会话
- Sentry 改为读取构建时注入的 DSN，自行构建的版本默认不上报
- 移除 GA4（Firebase Analytics）、Expo Observe 与 Expo Insights，构建不再注入 Firebase 配置；按实际收集的数据重写隐私政策
- 升级到 Expo 58，同步 workspace 依赖版本，argent 升级到 0.33.0
- 日志时间戳改为手动格式化，统一为 24 小时制
- 文档站迁移到 Starlight 并部署到 Cloudflare Workers，更新文档与 README 截图
- 移除 Metro HMR 模块解析修复
- 记录提交信息格式
- 大队列下「播放全部」与入队明显变快：队列改用 JSON 整体传输，只需要队列长度的地方不再读回整个队列，播放队列改为打开时才读取
- 数据库开启 WAL，读写不再互相阻塞
- 播放页的章节弹窗改为打开时才挂载；流光背景的流动降为每秒约 20 次更新，降低绘制开销

### Fixed

- 修复 B 站接口请求的 UA 过旧，可能导致加载缓慢或触发风控
- 修复部分 Hi-Res FLAC 播放到中途报错的问题
- 修复 Android 12 及以上后台播放时，更新通知可能导致崩溃的问题
- 修复备份导入导出、下载恢复时文件未写完就继续的问题，并完善备份临时文件清理
- 修复 WebDAV 目录为空时备份列表解析失败
- 修复歌词保存与旧格式迁移的可靠性问题
- 修复分享日志时可能缺少最新记录的问题，并限制日志写入队列大小
- 修复封面更换后仍显示之前加载失败状态的问题
- 修复 Android 波形进度条的绘制问题
- 修复远端歌单没有简介时按钮与分割线之间缺少间距
- 修复 19 个无法被 React Compiler 编译的组件与 hook
- 修复部分设备不支持指定触觉类型时重复上报错误
- 修复部分装扮的组件接口返回空数据时，解析主题崩溃
- 修复随机播放时预加载的「下一首」歌词不是实际的下一首
- 修复原生模块错误在 Sentry 中被错误聚合
- 修复 span 失败状态不准确，以及原生起播请求没有关联到对应 trace

## [2.8.0] - 2026-10-29

### Added

- 新增仅用于墨水屏的纯白背景模式，开启后禁用主题功能
- 进入歌词页面时自动隐藏桌面歌词，离开或切到后台后恢复
- 自动在音频流 url 请求失败时重试 backupUrl

### Fixed

- 修复词幕（Lyricon）连接失败后持续在后台重试的问题
- 部分 cdn 增加风控导致无法正常获取音频流

### Changed

- 默认不再在构建后保留 Gradle Daemon

## [2.7.0] - 2026-09-24

### Added

- 播放器支持播客模式——可以断点续播、查看章节、快进快退
- 播放器页面背景支持流光背景
- 播放器控制按钮支持长按显示提示
- 本地歌单支持清除失效视频
- 支持浏览并同步 B 站的「系列」视频列表
- 增加存储管理页面
- 播放列表页面支持拖拽排序
- 主页右上角增加前往 GitHub 点 Star 的入口

### Fixed

- 修复选择「启动时打开页面」不生效的问题
- 修复音乐库标签页始终停留在第一页的问题
- 修复正在播放条在部分场景下模态框显示异常的问题
- 修复上报播放记录失败时弹出提示的问题
- 修复获取视频收藏状态时数据为 `null` 导致的报错
- 修复本地歌单全选/反选失效的问题
- 修复在部分分页播放列表页面错误显示全选/反选功能的问题
- 修复 WavySlider 在切歌时会出现 use-after-free 的问题
- 避免将音源、网络或设备侧的播放器报错上报到 sentry
- 修复删除歌单时因竞态导致的 404 问题
- 有条件地渲染歌单页选择框，优化性能
- 在搜索页面过滤掉“课堂”类型的视频
- 修复在播放列表为空时切换随机模式时报错
- 修复 expo-ui 因竞态重入导致的崩溃问题
- 修复 SharedObject use-after-free 导致的崩溃问题
- 修复调用原生方法时 MediaController 还未初始化完成的问题

### Changed

- 恢复正在播放列表到 TrueSheet 实现
- 优化进入播放列表页面时的性能
- 优化播放器页面性能
- 将 NowPlayingBar 挂载到根布局，并使用 `react-native-ease` 执行布局动画
- 播放速度调节由按钮改为滑块
- 升级 TrueSheet 到 v4
- 音乐库改用更轻量的 Skeleton 实现
- 在根布局引入 react-freeze，冻结非活动标签页
- 升级 `react-native-pager-view` 到 9.0.4
- 功能菜单完全迁移到 Expo UI
- 优化远程歌单头部的操作按钮
- 移除分页歌单的全选功能
- 同步上游 react-native-bottom-tabs 依赖
- 重构设置页面分组

## [2.6.5] - 2026-09-04

### Added

- 支持通过 WebDAV 手动备份和恢复本地歌单与应用设置
- 使用自己开发的热更新后端
- 可在播放列表页跳转到当前播放项

### Changed

- 集成 expo-observer navigation matrics
- 使用 `react-native-nitro-fetch` 替换内置 fetch
- 彻底移除弹幕相关代码
- 备份格式升级至 v2；旧版本备份不再支持导入
- 将 PlayerQueue 切换到 `@swmansion/react-native-bottom-sheet` 实现
- 切换到轻量实现的 SplashVideoView，不再使用 expo-video
- 升级大量依赖

### Fixed

- 修复 Android 深色模式下启动页背景颜色不一致的问题
- 初始化频谱显示时正确捕获错误
- 修复大量 oxlint 报错
- 网易云部分特殊格式歌词解析失败
- 展开分 p 同步收藏夹失败
- 清除歌词后无法编辑
- 存在自定义 AppBar 背景时文字对比度不够
- 桌面歌词/状态栏歌词无法更新
- 修复 BBPLAYER-A2

## [2.6.4] - 2026-08-08

### Added

- 支持同步收藏夹时展开所有分 p 视频
- 使用 `react-native-plain-text` 优化列表性能

### Fixed

- 修复播放历史显示错误
- 「近期歌单」忽略动态合并歌单
- 修复歌词页面无法点击菜单按钮的问题
- 修复主题无法下载的问题
- 修复播放器页面不响应宽高变化的问题

## [2.6.2] - 2026-07-13

### Changed

- 重新设计播放条
- 升级到 RNGH v3
- 切换到 LegendList
- 优化进入播放列表页面时的流畅性
- 升级到 Expo 57，更新了大部分依赖
- 启用 Worklets Bundle Mode
- 优化播放器和歌词页面流畅度
- 优化播放队列体验

### Fixed

- 修复在频繁切歌时可能导致 bitmap 转换失败的问题

## [2.6.1] - 2026-06-24

### Changed

- 重构新用户引导页面

### Added

- 播放设置中新增「允许与其他软件同时播放」开关，关闭后音频焦点独占不被其他应用打断

### Fixed

- 修复了在按键导航栏模式下 NowPlayingBar 显示错误的问题
- 修复因竞态导致的闪退问题
- 修复 SplashScreen 视频播放卡死的问题
- 修复搜索装扮时结果为空导致的报错问题
- 避免将网络问题导致的播放器报错上报到 sentry
- 修复 PlayerLyrics 在歌词解析失败时弹出 toast 的问题，并使用 useMemo 缓存解析结果避免切换页面时重复解析
- 修复 bottom tabs 在软键盘升起时被错误抬升的问题
- 修复因图片过大导致软件崩溃的问题

## [2.6.0] - 2026-06-18

### Added

- 动态主题功能（❤️ https://github.com/lovegaoshi/azusa-player-mobile ）
- 歌单置顶
- 数据备份与恢复

## [2.5.2] - 2025-05-25

### Added

- 主页清爽模式
- 外观设置中支持一键切换 MyGO!!!!! 联动皮肤（动态切换底栏图标）

### Changed

- 重构 Bilibili 装扮/Garb API 的类型声明与解析逻辑，在 `types/apis/garb.ts` 中引入基于 `part_id` 辨识联合（Discriminated Union）的精确 API 返回结构。使用 TS 模版字面量体操动态生成空间背景键名，并全面清理了所有组件属性接口中的冗余未用字段，从而完全移除了 `resolveComponent` 中手动的类型强转以及冗余的 `nullableString` 工具函数。
- 将部分 ExpoUI TextField 回滚为 RNPaper TextField
- 优化播放列表与分享页面操作按钮样式，使其背景和图标颜色根据封面动态提取的主题色自动计算匹配，增强视觉一致性与美观度。
- 优化设置页面排序，添加许可证页面搜索及动画（支持 useTransition），重新设计手机号与二维码登录界面为美观的原生页面，并将分步组件重隔迁移至 Bilibili 账号设置目录下的局部组件。
- 将 `bilibiliApi` 与 `bilibiliApiClient` 及其所有调用处的参数由位置参数重构为对象参数

### Fixed

- 修复因 `expo-media-library` 重构而不再导出 `MediaLibrary.PermissionStatus` 导致的 TypeScript 编译报错问题，替换为直接从 `expo` 导入并使用 `PermissionStatus`。
- orpheus: 修复 `selectDirectory` 在部分设备上因 Android 框架竞态条件导致的 NullPointerException 崩溃。
- 播放器页面标题点击后直接展开/收起完整标题。
- 优化设置首页底部滚动空间和透明渐变遮罩。
- Bilibili 扫码登录和手机号登录改为独立页面。
- 歌词编辑弹窗新增清除歌词按钮，可标记当前歌曲跳过歌词并隐藏歌词显示。
- 评论区支持把 Bilibili 表情占位符渲染为对应图片。
- 设置页移除底部关于信息。
- 将 Bilibili 账号管理从通用设置拆出为独立页面，首页头像现在会进入该页面。
- Bilibili 相关 React Query 请求现在会把 `AbortSignal` 传递到底层 API 请求。
- 播放器页面歌曲标题过长时改为单行截断，避免挤占下方控制区域。
- 音乐库播放列表搜索框恢复使用 React Native Paper 实现。
- 修复从云端恢复或拉取共享歌单时，同名本地歌单会导致播放列表重复报错的问题。

## [2.5.1] - 2026-05-22

### Changed

- 将 update-publisher 中的默认编辑器由 VS Code 修改为 Zed

### Fixed

- 修复在 ComposeView attach 之前就 measure 导致的崩溃问题

## [2.5.0] - 2026-05-22

### Changed

- 优化热力图组件 WeeklyHeatMap，使其左侧星期几固定显示，不再随水平滑动而移动
- 使用 react-native-boost 对部分 View、Text 组件加速
- 关闭 r8 混淆并从构建工作流中移除上传 mapping 的步骤
- 将大量组件替换为 ExpoUI 原生组件
- 废弃并关闭弹幕功能，移除设置入口
- 重构播放器进度条
- 升级 react-native-tab-view，样式更新

### Added

- 搜索页面集成 up 主搜索
- 修改歌曲封面
- 魅族状态栏歌词

### Fixed

- 优化歌单列表的背景颜色提取算法
- 优化外部歌单导入功能，支持保存进度
- 优化组件，提高 React Compiler 编译通过率
- 共享歌单无法使用
- 设置页面按钮闪烁

## [2.4.5] - 2026-05-09

### Changed

- Orpheus: 优化歌词系统架构

### Added

- 支持车载歌词（Android：通过把当前歌词写入 MediaMetadata.title，在蓝牙 AVRCP 车机上显示）
- 支持自动下载新版并安装

### Fixed

- 修复因为开发者脑子进水导致的又一次无法上传播放记录的问题

## [2.4.4] - 2026-04-18

### Fixed

- 修复随机播放功能开销过大导致卡死的问题
- 修复离线模式下播放器进入错误状态后无法改出的问题
- 移除预加载歌词功能
- 修复部分手机阉割了 SAF 框架导致无法选择导出目录的问题（默认导出到 Music/BBPlayer）
- 修复上报播放记录到 b 站功能不可用的问题
- 支持在下载页面播放歌曲
- 修复最近播放页面点击歌曲无法播放的问题
- 修复从外部播放列表同步时无法恢复的问题

### Changed

- 把 player 相关监听器注册统一封装到 PlayerSideEffects 中
- Orpheus: 不再在主线程上运行所有异步函数，只把 player 调用部分放在主线程

## [2.4.3]

### Added

- 主页面集成播放历史热力图（GitHub 风格），展示每日播放统计
- 完全重构主页
- 桌面歌词坐标记忆功能（Y 坐标持久化）
- 歌词预加载下一首功能，提升切歌体验
- 歌单合并功能，支持多选本地歌单并去重合并
- 桌面/状态栏歌词在歌词修改或偏移调整时自动同步更新
- 桌面歌词面板新增「清空歌词」快捷按钮，点击后跳过该曲目的歌词自动获取，并在应用内显示提示；用户可随时通过手动搜索或编辑歌词来重新启用
- 无歌词（包括已跳过/未找到）时，自动隐藏桌面歌词面板和状态栏歌词，而非显示空白
- orpheus：重构随机播放模式，开启时直接将播放队列替换为随机后的顺序（当前歌曲置顶），播完一轮后自动重新打乱

### Changed

- 播放器主页标题平滑渐变效果重构为独立 Hook，实现 UI 与动画逻辑解耦
- 重构手机登录模块，采用自定义 Hook (`usePhoneLogin`) 与分步组件化架构，大幅简化状态逻辑并提升可维护性
- 新增 `useGeetest` Hook：将极验验证与发送验证码逻辑独立，实现验证逻辑的解耦与复用
- 模块化 `PlaylistSyncWorker`，解耦复杂的同步逻辑与 API 请求处理
- 为 `lyricService`、`lottie` 及 `crypto` 中的 `JSON.parse` 调用增加安全处理，防止非法数据导致崩溃
- 清理项目内多处未使用的导入及变量，优化代码体积

## [2.4.2] - 2026-03-12

### Added

- 支持 Lyricon 作为状态栏歌词后端
- 支持桌面歌词显示罗马音/翻译、逐字歌词

## [2.4.1] - 2026-03-01

### Changed

- 歌单支持同名，不再进行同名判断

### Added

- 歌单共享、协同编辑功能
- 状态栏歌词
- 导出歌曲

## [2.3.2] - 2026-02-25

### Added

- 为设置页面的所有子页面增加 NowPlayingBar
- 支持显示本地歌单播放完成所需的总时长
- orpheus：支持歌曲封面与音频同步下载及清理，支持补齐缺失封面，提升无网播放体验
- orpheus：引入全局图片本地缓存机制（基于 Glide 默认 LRU 策略，上限默认 250MB）
- 优化无网状态下的本地播放列表显示逻辑，高亮已下载和自动缓存的歌曲
- 本地播放列表支持拖拽排序：在多选模式下长按右侧拖拽手柄即可拖动曲目，自动滚动，松手后持久化新顺序

### Changed

- 播放器主页的主控制按钮替换为 Lottie 动画，并支持乐观更新状态
- 本地播放列表排序从整数 `order` 迁移至 Fractional Indexing（字符串键），排序时只更新单行，无需全量位移；旧数据启动时自动迁移
- orpheus：优化媒体通知的构建逻辑，优先加载本地已下载的封面图片
- orpheus：优化播放器生命周期，在实例被销毁后重新点击播放时自动触发重建
- 重构弹幕加载逻辑，避免无网或弱网状态下无限加载
- 优化歌词加载策略：无网络且无本地缓存时直接返回未找到，不再发起无效网络请求
- 替换 Material 3 动态颜色获取方案，由 `@pchmn/expo-material3-theme` 迁移至 Expo Router 内置的 `Color` API
- 优化 Sentry 异常上报规则，屏蔽播放器非关键性错误（如 Bilibili API 异常或常规网络错误）
- 替换 `react-native-paper` 按钮组件的底层实现为 RNGH 组件，提升交互性能
- 调整 protobuf 编译流程，将生成脚本移至 `prepare` 阶段，实现依赖安装时自动生成 `dm.js` 与 `dm.d.ts`
- 恢复播放器页面的滑动交互样式
- 重构歌词页面，底层使用 ScrollView 以提升滚动表现
- 重构首页用户信息的展示逻辑
- 重构设置页面路由结构，将其作为独立 stack 页面

### Fixed

- 修复本地播放列表在分页未加载完成时，将歌曲拖拽到当前列表底部会导致其被移动到全列表底部的问题
- 修复播放器主控件 Lottie 图标 `colorFilters` 不生效（始终显示红色）的问题，根本原因是 JSON 文件中 Stroke 图层颜色硬编码为红色且 lottie-react-native 对 Stroke 图层的 colorFilters 支持有限，已将三个 Lottie JSON 的 Stroke 颜色改为白色以使主题色正确叠加
- 修复应用启动后断网导致本地播放列表和数据触发无限加载的问题
- orpheus：修复桌面歌词锁定后重启应用，导致歌词无法移动且阻挡底层点击操作的问题
- 修复 `b23.tv` 短链接解析失败的问题（调整为从 HTML 响应中提取目标链接）
- 修复在开启系统三键导航的设备上，播放器底部控件可能与系统导航栏重叠的问题
- 修复获取网易云音乐歌单时，因 `playlist` 或 `creator` 等字段缺失引起的闪退
- 修复连续点击导致的分享失败问题，并补充了分享按钮的加载状态反馈
- orpheus：修复播放器因数据 (`data`) 为空时引发的解析异常
- 修复播放器页面底部偶现的异常白块问题
- 修复无网状态下，频繁弹出网络报错提示的问题
- orpheus：修复桌面歌词拖拽边界判定失效的问题，防止歌词被拖入状态栏区域导致无法触达
- orpheus：修复 `onDestroy` 方法在非预期线程执行的问题

## [2.3.0] - 2026-02-07

### Added

- 基于 `react-native-gesture-handler` 封装了 `Button` 组件，样式与 `react-native-paper` 保持一致
- 支持酷狗音乐歌词搜索
- 集成 Firebase Analytics
- 支持从 QQ 音乐 / 网易云音乐导入歌单并匹配 B 站视频
- 为关键 UI 组件添加 `testID` 以支持 Maestro E2E 测试
- 懒加载模态框加载时显示 `ActivityIndicator`
- 支持双击播放列表顶部回到顶端
- 实现播放器页面标题平滑渐变效果
- 播放列表页面背景支持封面主题色
- 支持下滑关闭播放器页面
- 支持网易云罗马音及逐字歌词，并支持在翻译与罗马音间切换
- 增加歌词编辑格式校验及行号错误提示
- 支持在播放器页面显示弹幕

### Changed

- 优化数据库迁移检查，通过缓存 Schema 版本跳过冗余 SQL 查询
- 移除 trackService 中的标题重复检查
- 播放器网络库（orpheus）从 Cronet 切换至 OkHttp
- 启用 R8 混淆并移除 reanimated 的 Static Flags
- 重构 RootLayout 的 SplashScreen 显示逻辑
- 增强播放器后台留存能力
- 重构 `PlayerLyrics.tsx`，实现歌词偏移面板与解析逻辑解耦
- 优化 `KaraokeWord` 组件性能，仅在当前行监听播放时间以减少冗余渲染
- 优化频谱在暂停时的回落动画
- 将 `eslint-plugin-modal` 移出 `apps/mobile` 并作为一个单独的包 `@bbplayer/eslint-plugin` 放在 `packages` 目录下
- 将所有 `@roitium` 作用域的包迁移至 `@bbplayer` 作用域
- 更新文档和 README，补充逐字歌词和歌词罗马音的功能说明
- 重构设置页面，将歌词相关设置移动到独立的「歌词」分类中

### Fixed

- 修复单曲循环模式下播放完最后一首不循环的问题 (Thanks to @k88936 #199)
- 修复 `reportErrorToSentry` 上报非 Error 类型错误时显示为 `[object Object]` 的问题
- 修复 `DonationQRModal` 在部分 Android 设备上因导入方式错误导致的崩溃
- 修复歌词搜索失败时错误上报 `FileSystemError` 到 Sentry 的问题
- 修复 `ToastContext` 未初始化导致的应用崩溃
- 修复因 Cookie 键名包含无效字符（如换行符）导致的崩溃，并增加自动修复提示
- 修复播放列表结束后点击播放按钮无效的问题，现会从头开始播放
- 修复 `external-sync` 和 `useExternalPlaylistSyncStore` 中的 React Compiler 优化跳过问题
- 优化播放列表在屏幕较窄时的布局显示
- 修复播放队列模态框中使用 `RectButton` 无法点击的问题，并移除删除按钮的涟漪效果
- 修复播放器页面在部分小屏设备上无法滚动的问题
- 优化播放器页面在小屏设备上的显示，支持滚动查看完整内容

## [2.2.4] - 2026-01-30

### Added

- 显示频谱功能

### Changed

- 改为 monorepo
- 将 TypeScript 及相关依赖统一管理到 root package.json
- 使用 `@nandorojo/galeria` 替代 `react-native-awesome-gallery`
- 使用 `react-native-fast-squircle` 替换主要 UI 元素的圆角矩形为 squircle
- 统一列表项的设计风格（尺寸、圆角）
- 将 `apps/bbplayer` 重命名为 `apps/mobile`

### Fixed

- 修复搜索播放列表时，错误地过滤了远程播放列表的问题
- 修复播放器页面 ANR 问题

## [2.2.3] - 2026-01-28

### Added

- 集成 commitlint 和 lefthook 以规范 commit 信息
- 同步本地歌单到 b 站收藏夹（不稳定，容易被风控）
- 收藏夹同步现在会显示详细的进度模态框
- 对 IOS 进行基础的适配
- 使用 useDeferredValue 优化本地播放列表、本地歌单详情页和首页搜索的输入响应速度
- 使用 useTransition 优化音乐库 Tab 切换体验，减少卡顿感
- 重构播放器 Hooks，使用全局 Zustand Store 管理播放状态，减少 JS 与 Native 之间的通信开销

### Changed

- 重构 `RemoteTrackList` 和 `LocalTrackList` 组件的 Props，将选择相关状态合并为 `selection` 对象，并直接继承 `FlashList` 的 Props以获得更好的灵活性
- 使用 react-native-keyboard-controller 的 API 重构 AnimatedModalOverlay
- 重构 `src/lib/api/bilibili/api.ts` 为 Class
- 修复冷启动时 Deep Link 无法跳转的问题
- 创建/修改歌曲或播放列表时，禁止使用重复的名称
- 将 `app.bbplayer.roitium.com` 作为 Deep Link 的 host
- 关闭 dolby / hires 音源
- 启用 reanimated 的 Static Flags：`ANDROID_SYNCHRONOUSLY_UPDATE_UI_PROPS`、`IOS_SYNCHRONOUSLY_UPDATE_UI_PROPS`、`USE_COMMIT_HOOK_ONLY_FOR_REACT_COMMITS`

## [2.2.2] - 2026-01-25

### Changed

- 重构分享卡片组件，优化预览生成逻辑，并支持带有分 P 参数的分享链接
- 支持播放器页面显示缓冲进度
- 升级到 expo55-beta
- 优化 version code 逻辑，使用 commit 数量作为 version code
- 增加 nightly 构建
- 切换到 sonner-native
- 升级 expo-image-theme-colors 依赖到 0.2.1，支持传入图片 url 提取封面色
- 升级 expo-orpheus 到 0.9.4，支持断开蓝牙时暂停播放

### Added

- prevent progress bar regression & add debounce to PlayButton (Thanks to @longlin10086 #153)
- fix: update PlaySlide info after song's change (Thanks to @longlin10086 #159)
- feat: add PlayControls overlay to LyricPage (Thanks to @longlin10086 #164)

## [2.2.0] - 2026-01-23

### Changed

- 升级依赖

### Added

- 添加本地播放列表搜索功能
- 为播放列表模态框增加遮罩（Thanks to @longlin10086 #146）
- 支持跳转到分 p 视频播放列表时滚动并高亮指定分 p
- 支持分享歌曲、歌词卡片
- 使用 TrueSheet 替换 @gorhom/bottom-sheet
- 部分下拉菜单重构为 bottom sheet 样式，更清晰

## [2.1.9] - 2026-01-22

### Fixed

- BBPLAYER-5N

### Changed

- ci 增加构建 armabi-v7a、x86、x86_64 的工作流
- 使用 React.lazy() 动态导入模态组件并用 Suspense 边界包装渲染

### Added

- 为 Playlist 和 Library 页面增加 Skeleton
- 支持 qq 音乐作为歌词源
- 搜索时高亮搜索结果中的关键字
- 支持播放器页面播放速度调整
- 支持将播放队列保存为播放列表

## [2.1.8] - 2026-01-13

### Added

- 重新设计播放器进度条
- 增加~~讨口子~~捐赠页面
- 桌面歌词
- 通知栏增加切换循环模式按钮
- 尝试启用 dolby / hires 音源

### Changed

- 移除了未使用的依赖

### Fixed

- 修复登录二维码可能为空导致的报错
- 修复部分 bilibili api 返回 data 为 null 导致的报错

## [2.1.6] - 2026-01-06

### Fixed

- 再次尝试修复播放器页面卡顿问题（😭）
- 尝试修复 `cannot use a recycled source in createBitmap` 错误（expo-orpheus@0.7.2）(然而问题依然存在)

### Added

- 新增启动时自动播放功能
- 重构设置页面，增加二级目录，更简洁
- 评论区功能

### Changed

- 升级了 expo 相关依赖库版本

## [2.1.5] - 2025-12-31

### Fixed

- remove unexpected white space above bottom tabs (Thanks to @imoyy #107)
- 修复歌曲播放完成后点击播放，无法重新播放的问题

### Added

- 增加 NowPlayingBar 底部沉浸样式 (Thanks to @imoyy #110)
- 增加 NowPlayingBar 滑动手势操作 (Thanks to @imoyy #110)
- 支持边下边播缓存

## [2.1.4] - 2025-12-20

### Added

- 切换到 Orpheus 音频库，取代 RNTP

### Fixed

- 尝试修复播放器页面卡顿的问题

## [1.4.3] - 2025-12-01

### Added

- 支持实验性响度均衡（默认不启用）
- 支持在软件启动时恢复上次播放进度（默认不启用）

### Fixed

- **Refactored `PhoneLoginModal`** into a modular, hook-based architecture.
- **`usePhoneLogin` FSM Refactor**: Further refined the login hook by implementing a **Finite State Machine (FSM)** using `useReducer`. This consolidated scattered state variables (like `isSendingCode`, `isLoggingIn`, and various error strings) into a single, predictable state object, reducing potential bugs from invalid state combinations.
- **Refined with FSM**: Implemented a **Finite State Machine (FSM)** using `useReducer` within the hook to consolidate many `isXXX` and `xxError` variables into a single, predictable state object.
- **`useGeetest` Hook Extraction**: Extracted the Geetest captcha parsing and SMS sending logic into a dedicated `useGeetest` hook. This further modularizes the authentication flow and makes the captcha logic reusable for other potential entry points.
- Splitting the UI into modular step components: `InputPhoneStep`, `GeetestVerifyStep`, `InputCodeStep`, and `SuccessStep`.
- **Decoupled database and store initialization** in `db.ts` to prevent startup race conditions.
- 修复 `DatabaseLauncher has already started. Create a new instance in order to launch a new version.` 错误

## [1.4.2] - 2025-11-09

### Added

- 完善「稍后再看」页面功能
- 支持多种播放器背景风格——渐变、流光、默认 md3 固定背景
- 支持在「开发者页面」设置热更新渠道
- 增加了一些 Sentry Spans 埋点，试图提高项目可观测性

### Changed

- 优化歌词页面

### Fixed

- 修复合集 ps 过大，导致 api 返回数据错误的问题
- 修复 Cover Placeholder 乱码问题
- 不再尝试使用 dolby/hi-res 音源，避免 `android-failed-runtime-check` 错误

## [1.4.0] - 2025-11-02

### Added

- 清除所有歌词缓存（在「开发者页面」）
- 基于 B 站视频 bgm 识别结果精准搜索歌词
- 切换到 expo-router
- 改进了歌词页面与交互逻辑（灵感来自 Salt Player + Spotify，给前辈们磕头了咚咚咚）
- 可通过播放器页的下拉菜单跳转视频详情页
- 将 B 站「稍后再看」作为播放列表（置顶在「播放列表」页面）

### Fixed

- 一些减少 rerender 次数的优化
- 使用 [react-native-paper/4807](https://github.com/callstack/react-native-paper/issues/4807) 中提到的 Menu 组件修复方法，移除 patch

## [1.3.6] - 2025-10-26

### Added

- 给视频/播放列表封面加了个渐变 placeholder
- 本地播放列表使用基于游标的无限滚动
- 定时关闭功能
- 点击通知可跳转到下载页面

### Fixed

- 对 NowPlayingBar 的 ProgressBar 的颜色和位置进行一点修复，更符合直觉
- 直接在 Sentry.init 中忽略 ExpoHaptics 的错误
- 这次真的修复了模态框错位的问题（确信）

## [1.3.5] - 2025-10-26

### Fixed

- 因图片缓存在内存导致的 OOM
- 部分用户手机不支持振动反馈
- 合集/分 p 同步时与原始顺序不一致
- 修复在导航未初始化完成前尝试打开更新模态框

### Added

- 播放排行榜页面支持点击直接播放，且支持无限滚动查看所有播放记录

### Changed

- 增加了 issue 模板
- 支持构建 preview 版本，并分离了不同版本的包名
- 删除了 gemini-cli 的 workflow

## [1.3.4] - 2025-10-15

### Fixed

- 修复 App Linking 不生效的问题

## [1.3.3] - 2025-10-15

### Added

- 手动检查更新
- 增加 `CHANGELOG.md` 文件

### Changed

- 将所有源代码移入 `src` 目录
- `update.json` 中增加一个 `listed_notes` 字段，用于更清晰展示更新日志

### Fixed

- 修复了强制更新不生效的问题

## [1.3.2] - 2025-10-14

### Added

- 为一部分交互添加了触觉反馈

### Changed

- 修改一部分组件使其符合 React Compiler 规范
- 升级了一些依赖包
- 移除了页面加载时强制显示的 ActivityIndicator

### Fixed

- 修复了更新音频流时抛出的 BilibiliApiError 会被错误上报的问题

<!-- Links -->

[keep a changelog]: https://keepachangelog.com/en/1.0.0/
[semantic versioning]: https://semver.org/spec/v2.0.0.html
[pride versioning]: https://pridever.org/

<!-- Versions -->

[unreleased]: https://github.com/bbplayer-app/BBPlayer/compare/v2.8.2...HEAD
[2.8.2]: https://github.com/bbplayer-app/BBPlayer/compare/v2.8.0...v2.8.2
[2.8.0]: https://github.com/bbplayer-app/BBPlayer/compare/v2.7.0...v2.8.0
[1.3.2]: https://github.com/bbplayer-app/BBPlayer/compare/v1.3.1...v1.3.2
[1.3.3]: https://github.com/bbplayer-app/BBPlayer/compare/v1.3.2...v1.3.3
[1.3.4]: https://github.com/bbplayer-app/BBPlayer/compare/v1.3.3...v1.3.4
[1.3.5]: https://github.com/bbplayer-app/BBPlayer/compare/v1.3.4...v1.3.5
[1.3.6]: https://github.com/bbplayer-app/BBPlayer/compare/v1.3.5...v1.3.6
[1.4.0]: https://github.com/bbplayer-app/BBPlayer/compare/v1.3.6...v1.4.0
[1.4.2]: https://github.com/bbplayer-app/BBPlayer/compare/v1.4.0...v1.4.2
[1.4.3]: https://github.com/bbplayer-app/BBPlayer/compare/v1.4.2...v1.4.3
[2.1.4]: https://github.com/bbplayer-app/BBPlayer/compare/v1.4.3...v2.1.4
[2.1.5]: https://github.com/bbplayer-app/BBPlayer/compare/v2.1.4...v2.1.5
[2.1.6]: https://github.com/bbplayer-app/BBPlayer/compare/v2.1.5...v2.1.6
[2.1.8]: https://github.com/bbplayer-app/BBPlayer/compare/v2.1.6...v2.1.8
[2.1.9]: https://github.com/bbplayer-app/BBPlayer/compare/v2.1.8...v2.1.9
[2.2.0]: https://github.com/bbplayer-app/BBPlayer/compare/v2.1.9...v2.2.0
[2.2.2]: https://github.com/bbplayer-app/BBPlayer/compare/v2.2.0...v2.2.2
[2.2.3]: https://github.com/bbplayer-app/BBPlayer/compare/v2.2.2...v2.2.3
[2.2.4]: https://github.com/bbplayer-app/BBPlayer/compare/v2.2.3...v2.2.4
[2.3.0]: https://github.com/bbplayer-app/BBPlayer/compare/v2.2.4...v2.3.0
[2.3.2]: https://github.com/bbplayer-app/BBPlayer/compare/v2.3.0...v2.3.2
[2.4.1]: https://github.com/bbplayer-app/BBPlayer/compare/v2.3.2...v2.4.1
[2.4.2]: https://github.com/bbplayer-app/BBPlayer/compare/v2.4.1...v2.4.2
[2.4.4]: https://github.com/bbplayer-app/BBPlayer/compare/v2.4.1...v2.4.4
[2.5.0]: https://github.com/bbplayer-app/BBPlayer/compare/v2.4.6...v2.5.0
[2.5.2]: https://github.com/bbplayer-app/BBPlayer/compare/v2.5.1...v2.5.2
[2.6.0]: https://github.com/bbplayer-app/BBPlayer/compare/v2.5.2...v2.6.0
[2.6.1]: https://github.com/bbplayer-app/BBPlayer/compare/v2.6.0...v2.6.1
[2.6.2]: https://github.com/bbplayer-app/BBPlayer/compare/v2.6.1...v2.6.2
[2.6.4]: https://github.com/bbplayer-app/BBPlayer/compare/v2.6.2...v2.6.4
[2.6.5]: https://github.com/bbplayer-app/BBPlayer/compare/v2.6.4...v2.6.5
[2.7.0]: https://github.com/bbplayer-app/BBPlayer/compare/v2.6.5...v2.7.0
