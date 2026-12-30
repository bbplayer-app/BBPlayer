import { requireNativeModule, NativeModule } from 'expo-modules-core'
import { Platform } from 'react-native'

import type { EqualizerSettings } from './equalizerPresets'

export enum PlaybackState {
	IDLE = 1,
	BUFFERING = 2,
	READY = 3,
	ENDED = 4,
}

export enum RepeatMode {
	OFF = 0,
	TRACK = 1,
	QUEUE = 2,
}

export enum TransitionReason {
	REPEAT = 0,
	AUTO = 1,
	SEEK = 2,
	PLAYLIST_CHANGED = 3,
}

/** 进入音频时的起播位置策略。 */
export enum ResumeStrategy {
	/** 始终从头开始。 */
	NONE = 0,
	/** 播客模式：使用该音频保存的逐首断点续播。 */
	PODCAST = 1,
}

export interface Track {
	id: string
	url: string
	/** 原始音频的缓存和下载标识，默认使用 id。 */
	sourceKey?: string
	/** 原始音频上的绝对毫秒区间 [startMs, endMs)，播放进度从 0 开始。 */
	startMs?: number
	endMs?: number
	title?: string
	artist?: string
	artwork?: string
	duration?: number
}

export interface LyricSpan {
	text: string
	startTime: number // ms
	endTime: number // ms
	duration: number // ms
}

export interface LyricLine {
	timestamp: number // seconds
	endTime?: number // seconds
	text: string
	translation?: string
	romaji?: string
	spans?: LyricSpan[]
}

export interface LyricsData {
	lyrics: LyricLine[]
	offset: number
}

export type LyricConsumer = 'desktop' | 'statusBar' | 'car'

export type BilibiliCdnPreference =
	| 'auto'
	| 'ali'
	| 'tencent'
	| 'huawei'
	| 'akamai'

export type AudioQualityPreference =
	| 'low'
	| 'standard'
	| 'high'
	| 'hires'
	| 'dolby'

export type AudioQuality = AudioQualityPreference

export type AudioQualityActualKind =
	| 'dolby'
	| 'hires'
	| 'normal'
	| 'durl'
	| 'local'
	| 'unknown'

/**
 * 没按所选音质播放、又不是因为视频没有这一档时的原因，在加载这首时定下。
 * - spectrum：iOS 加载这首时开着频谱，选了 MP4（频谱只能从 MP4 里取音频数据）。之后关掉频谱，这首仍是 MP4
 */
export type AudioQualityFallbackReason = 'spectrum'

export interface AudioQualityInfo {
	preferredQuality: AudioQualityPreference
	actualKind: AudioQualityActualKind
	actualStreamId: number | null
	codecs: string | null
	bandwidth: number | null
	isFallback: boolean
	isFromDownloadCache: boolean
	availableQualities?: AudioQuality[]
	fallbackReason?: AudioQualityFallbackReason
	/** 当前曲目各档音质 B 站标注的平均码率（bps），用于估算大小；没有的档位不出现 */
	qualityBandwidths?: Partial<Record<AudioQuality, number>>
}

/**
 * 设备播放杜比全景声（E-AC-3 JOC）的能力。
 * - atmos：能直通或有系统 JOC 解码器，可以保留全景声
 * - dolby：系统能解杜比数字+（E-AC-3），但不保证有全景声效果
 * - none：只能 FFmpeg 软解（只有 5.1 下混），杜比偏好会按 Hi-Res 请求
 */
export type DolbySupportLevel = 'atmos' | 'dolby' | 'none'

export interface DolbySupportInfo {
	level: DolbySupportLevel
	jocDecoders: string[]
	eac3Decoders: string[]
	/** 当前输出设备能否直通，接上 HDMI 等设备后可能变化 */
	jocPassthrough: boolean
	eac3Passthrough: boolean
}

export interface ReloadAudioQualityResult {
	reloaded: boolean
	/**
	 * spectrum：iOS 开着频谱，这首放的是或马上会是频谱用的 MP4，不重新加载，所选音质在关掉频谱后生效。
	 * 换 MP4 没成功、还在放 HLS 的曲目照常切档
	 * failed：iOS 取新音质的流失败或没有可用链接，这首接着放原来的流
	 * not_loaded：iOS 这首还没加载（恢复会话后还没按播放，或取流失败），按播放时用新音质加载
	 */
	reason:
		| 'reloaded'
		| 'downloaded'
		| 'not_bilibili'
		| 'no_track'
		| 'spectrum'
		| 'failed'
		| 'not_loaded'
}

export interface AndroidPlaybackErrorEvent {
	platform: 'android'
	errorCode: number
	errorCodeName: string | null
	timestamp: string
	message: string | null
	stackTrace: string
	rootCauseClass: string
	rootCauseMessage: string
}

export interface IosPlaybackErrorEvent {
	platform: 'ios'
	error: string
}

export type PlaybackErrorEvent =
	| AndroidPlaybackErrorEvent
	| IosPlaybackErrorEvent

/** 过渡方式，见原生 TransitionPlanner.Mode */
export type TransitionMode =
	| 'crossfade'
	| 'fade_then_cut'
	| 'hard_cut'
	| 'fade_in'
	| 'beat_mix'
	| 'echo_out'

export type TransitionPhase =
	| 'idle'
	| 'planned'
	| 'armed'
	| 'mixing'
	| 'done'
	| 'skipped'

export type TransitionChoice = 'skip' | 'plain' | 'auto'

export interface TransitionLane {
	side: 'out' | 'in'
	target:
		| 'gain'
		| 'low'
		| 'mid'
		| 'high'
		| 'high_pass_hz'
		| 'low_pass_hz'
		| 'delay_send'
		| 'reverb_send'
	/** 从切点开始的输出时钟，滤波器用 Hz，其余为线性系数 */
	points: { ms: number; value: number }[]
}

export interface TransitionPlan {
	/** 组合编排。旧记录和规则回退缺省，空轨道表示只使用基础淡化与分频。 */
	program?: {
		delayMs: number | null
		tailMs: number
		lanes: TransitionLane[]
	} | null
	mode: TransitionMode
	/** analyzed：按分析结果安排；fallback：分析没完成，按默认时长 */
	source: string
	/** 没做成对拍混音的原因（tempo_diff、low_confidence、mix_meter_clash、user 等），做成了为 null */
	beatSkip: string | null
	/** 上一首开始淡出/切换的时间（上一首的媒体时间，毫秒） */
	cutMs: number
	/**
	 * 切点之后上一首保持多久再淡出。对拍混音（beat_mix）时是上一首的媒体时间，
	 * 上一首变速时实际听到的时长要按 auxSpeed 换算；其他模式就是实际时长
	 */
	outHoldMs: number
	/** 淡出时长（实际听到的时长） */
	outFadeMs: number
	/** 下一首在 cutMs 之后多久开始淡入，时间基准同 outHoldMs */
	inOffsetMs: number
	/** 淡入时长（实际听到的时长） */
	inFadeMs: number
	/** 下一首从哪里开始放（下一首的媒体时间） */
	inStartMs: number
	/** 对拍混音时换低音的时间（切点之后多久，时间基准同 outHoldMs） */
	bassSwapMs: number | null
	mixBeats: number | null
	/** 对拍混音时上一首的变速倍率 */
	auxSpeed: number | null
	/** 上一首变速时倍率从 1 线性变到 auxSpeed 用的时长（实际时长），不变速时为 null */
	auxRampMs: number | null
	tempoDiffPct: number | null
	tailGrid: string | null
	headGrid: string | null
	/** 怀疑认成两倍速、按一半速度对拍的一侧：tail、head、both */
	halved: string | null
	/** 对拍方案的代价，各候选里选最小 */
	cost: number | null
	/** 对拍交接里两首人声叠在一起的程度（0–1），没有人声数据时为 null */
	vocalClash: number | null
	/** 回声收尾的回声间隔（上一首的一拍或两拍），不是回声收尾时为 null */
	echoDelayMs: number | null
	/** 想回声收尾但没做的原因：no_end、outside_valid、too_early */
	echoSkip: string | null
	/** 回声点附近的人声概率（没做时是找过的里面最大的） */
	echoVocal: number | null
	/** 为了避开人声，回声点比渐弱前最后一个小节提前了多久 */
	echoBackMs: number | null
	/** 淡出后切换时用滤波冲刷：下一首进来前 washBeforeMs 起上一首先收低音再收中频，进来后 washAfterMs 收完 */
	wash: boolean
	washBeforeMs: number | null
	washAfterMs: number | null
}

/** 响度包络：第 i 个点对应 startMs + i * stepMs，单位 dB */
export interface TransitionEnvelope {
	startMs: number
	stepMs: number
	db: number[]
}

export interface TransitionBeats {
	firstBeatMs: number
	periodMs: number
	bpm: number
	count: number
	/** 某个小节首拍的时间，不可信时为 null */
	downbeatMs: number | null
	/** 一小节几拍，小节不可信时为 null */
	barBeats: number | null
	confidence: number
	/** 是按一半速度的网格（对拍时当成认成了两倍速） */
	halved: boolean
}

export interface TransitionInfo {
	phase: TransitionPhase
	/** 上一首（当前这首） */
	fromId?: string | null
	toId?: string | null
	/** phase 为 skipped 时的原因 */
	skipReason?: string | null
	userChoice?: TransitionChoice | null
	plan?: TransitionPlan
	tail?: TransitionEnvelope | null
	head?: TransitionEnvelope | null
	tailBeats?: TransitionBeats | null
	headBeats?: TransitionBeats | null
}

/** 过渡结果：done 完成；skipped 没做（reason 见 skipReason）；aborted 没接上；cancelled 接上前取消；interrupted 接上后被打断 */
export type TransitionOutcome =
	| 'done'
	| 'skipped'
	| 'aborted'
	| 'cancelled'
	| 'interrupted'

/** 过渡时混音器的诊断数据 */
export interface TransitionMixerStats {
	reason?: string
	alignError?: number | null
	alignOffsetMs?: number | null
	lateMs?: number | null
	peakDb?: number
	limitedMs?: number
	clippedSamples?: number
	inGapMs?: number
	inGaps?: number
	inJumps?: number
	outJumps?: number
	maxJumpMs?: number
	outRate?: number | null
	sampleRate?: number
}

export interface TransitionHistoryTrack {
	id: string
	title?: string | null
	artist?: string | null
}

export interface TransitionKey {
	name: string
	camelot: string
	confidence: number
}

/** 分析结果磁盘缓存的统计 */
export interface AnalysisStats {
	/** 有记录的歌数 */
	tracks: number
	/** 按段（TAIL、HEAD、FULL）：条数、明细字节、当前算法版本的条数 */
	segments: Record<string, { count: number; bytes: number; current: number }>
	/** 摘要行数 */
	features: number
	/** EffNet embedding / 风格向量条数 */
	embeddings: number
	/** embedding 向量总字节数 */
	embeddingBytes: number
	embeddingCapBytes: number
	/** 风格标签条数 */
	tagScores: number
	detailBytes: number
	detailCapBytes: number
	/** 数据库文件（含 WAL）大小 */
	fileBytes: number
	analyzerVersion: number
	schemaVersion: number
}

/** 一首歌的 EffNet 结果（只在全曲分析听过一部分以后才有） */
export interface SoundProfile {
	/** Discogs 风格前几名，形如 `Electronic---House`，分数 0–1 */
	styles: { label: string; score: number }[]
	/** 整首 embedding 余弦相似度最高的几首 */
	similar: { mediaId: string; score: number }[]
	/** 全曲分析听够后晋升出的整首摘要；还没晋升时为 null */
	full: FullTrackFeatures | null
}

/** 整首摘要（全曲分析） */
export interface FullTrackFeatures {
	bpm: number | null
	beatConfidence: number | null
	barBeats: number | null
	/** Camelot 记号，如 `8A` */
	camelot: string | null
	keyConfidence: number | null
	/** 积分响度（LUFS） */
	integratedLufs: number | null
	loudnessMedianDb: number | null
	/** 有人声的比例 0–1 */
	vocalRatio: number | null
	/** 开头起音：SHARP / NORMAL / SLOW */
	headAttack: string | null
	/** 结尾自然渐弱长度（毫秒） */
	tailFadeMs: number | null
}

/** 一条过渡历史 */
export interface TransitionHistoryRecord {
	/** 时间戳（毫秒） */
	at: number
	outcome: TransitionOutcome
	reason?: string | null
	from?: TransitionHistoryTrack | null
	to?: TransitionHistoryTrack | null
	/** 分析状态：none、pending、ready、failed */
	tailStatus?: string | null
	headStatus?: string | null
	plan?: TransitionPlan | null
	tailBeats?: TransitionBeats | null
	headBeats?: TransitionBeats | null
	tailKey?: TransitionKey | null
	headKey?: TransitionKey | null
	mixer?: TransitionMixerStats | null
	userChoice?: TransitionChoice | null
	/** 模型这次的打分与选择（有模型结果时才有） */
	automix?: {
		modelMode: string
		modelCutMs: number
		modelInStartMs: number
		/** 产出这次决策的模型代次 */
		modelGeneration?: number
		modelScore: number | null
		biasedScore?: number | null
		/** 本次实际生效的偏好：模式名 → 分数偏移（-1.0..1.0） */
		bias?: Record<string, number>
		/** 模型方案是否真的被采用；false 表示回退到了固定方案 */
		usedModel?: boolean
		candidates: number
		/** 打分最高的几个候选，只在原始记录里，调试页复制 JSON 时可见 */
		topCandidates?: {
			mode: string
			cutMs: number
			inStartMs: number
			score: number | null
			biasedScore: number | null
			bias: number
		}[]
		tailProfile: boolean
		headProfile: boolean
	} | null
}

/** 过渡历史的总量和结果分布 */
export interface TransitionHistoryCounts {
	/** 当前服务加载的模型，null 表示加载失败，旧客户端缺省 */
	modelGeneration?: number | null
	total: number
	outcomes: Record<string, number>
}

export type OrpheusEvents = {
	onPreviewStateChanged(event: {
		requestId: string
		state: 'buffering' | 'playing' | 'paused' | 'ended'
	}): void
	onPreviewPositionChanged(event: {
		requestId: string
		positionMs: number
	}): void
	onPreviewError(event: { requestId: string; message: string }): void
	onPlaybackStateChanged(event: { state: PlaybackState }): void
	onTrackStarted(event: { trackId: string; reason: TransitionReason }): void
	onTrackFinished(event: {
		trackId: string
		startMs?: number
		finalPosition: number
		duration: number
	}): void
	onHeadlessEvent(event: OrpheusHeadlessEvent): void
	onPlayerError(event: PlaybackErrorEvent): void
	onSpectrumVisualizerEnabledChanged(event: { enabled: boolean }): void
	onPositionUpdate(event: {
		position: number
		duration: number
		buffered: number
	}): void
	onIsPlayingChanged(event: { status: boolean }): void
	onDownloadUpdated(event: DownloadTask): void
	onCoverDownloadProgress(event: {
		current: number
		total: number
		trackId: string
		status: 'success' | 'failed'
	}): void
	onPlaybackSpeedChanged(event: { speed: number }): void
	onAudioQualityChanged(event: AudioQualityInfo): void
	onEqualizerChanged(event: EqualizerSettings): void
	onExportProgress(event: {
		progress?: number
		currentId: string
		index?: number
		total?: number
		status: 'success' | 'error'
		message?: string
	}): void
	onStatusBarLyricsStatusChanged(): void
	onQueueChanged(): void
	/** 仅 Android：与播放服务的连接失败且重连也失败，播放器在本次运行中不可用 */
	onControllerConnectFailed(event: { message: string }): void
	/** 仅 Android：当前这首结尾的过渡计划或进度变化 */
	onTransitionChanged(event: TransitionInfo): void
}

export interface OrpheusHeadlessTrackStartedEvent {
	eventName: 'onTrackStarted'
	trackId: string
	reason: number
}

export interface OrpheusHeadlessTrackFinishedEvent {
	eventName: 'onTrackFinished'
	trackId: string
	/** 已结束播放项在源音频内的起点，完整曲目为 0。 */
	startMs?: number
	finalPosition: number
	duration: number
}

export interface OrpheusHeadlessTrackPausedEvent {
	eventName: 'onTrackPaused'
}

export interface OrpheusHeadlessTrackResumedEvent {
	eventName: 'onTrackResumed'
}

export interface OrpheusHeadlessRequestClearLyricsEvent {
	eventName: 'onRequestClearLyrics'
	trackId: string
}

export type OrpheusHeadlessEvent =
	| OrpheusHeadlessTrackStartedEvent
	| OrpheusHeadlessTrackFinishedEvent
	| OrpheusHeadlessTrackPausedEvent
	| OrpheusHeadlessTrackResumedEvent
	| OrpheusHeadlessRequestClearLyricsEvent

/** 内部使用的原生接口定义 */
declare class NativeOrpheusModule extends NativeModule<OrpheusEvents> {
	/** 优先使用指定服务商的常规节点，再尝试其余常规节点，mcdn 最后兜底。 */
	preferredBilibiliCdn: BilibiliCdnPreference
	preferredAudioQuality: AudioQualityPreference
	/** 原生服务启动时是否恢复上次保存的队列索引和播放位置。 */
	restorePlaybackPositionEnabled: boolean
	/** Android 创建播放器时是否应用已保存的响度标准化增益。 */
	loudnessNormalizationEnabled: boolean
	/** Android 服务恢复状态后是否自动开始播放。 */
	autoplayOnStartEnabled: boolean
	/** Android 上歌曲之间是否淡入淡出（crossfade），默认关闭。 */
	crossfadeEnabled: boolean
	/** 淡入淡出时长（毫秒），原生端限制在 1000–12000，默认 6000。 */
	crossfadeDurationMs: number
	/** 各过渡方式的偏好等级（-2..2）JSON；只影响模型最终排序。 */
	autoMixBiasJson: string
	/** 实验开关：允许跳过下一首没拍子的前奏，从拍子可信处开始对拍。 */
	autoMixIntroSkipEnabled: boolean
	/** 终极 opt-out：完全绕过混音器，播放回到原始管线（会把当前音频输出重建一次）。 */
	mixerBypassed: boolean
	/** 是否向 Android 系统媒体控件提供专辑封面；原始曲目信息不受影响。 */
	isNotificationArtworkEnabled: boolean
	/**
	 * 进入音频时的起播位置策略，取值使用导出的 `ResumeStrategy`。
	 *
	 * 原生端持久化该值，冷启动时无需等待 JS 即可生效。
	 */
	playbackResumeStrategy: ResumeStrategy
	/** 是否显示并启用音频频谱分析。 */
	isSpectrumVisualizerEnabled: boolean
	/** 是否启用原生 10 段均衡器。 */
	isEqualizerEnabled: boolean
	/** 功耗测量用（仅 Android，重启 App 后生效）：不用 FFmpeg，PCM 也交给 MediaCodec 解码。 */
	testForceMediaCodec: boolean
	/** 原生存储中桌面悬浮歌词窗口当前是否标记为显示。 */
	isDesktopLyricsShown: boolean
	/** 桌面悬浮歌词窗口是否锁定为不可拖动。 */
	isDesktopLyricsLocked: boolean
	/** 是否向当前配置的 Android 状态栏歌词后端发送歌词。 */
	isStatusBarLyricsEnabled: boolean
	/** 是否把翻译歌词写入 Android Auto / 车机媒体元数据。 */
	isCarLyricsEnabled: boolean
	/**
	 * Android 状态栏歌词后端 id。
	 *
	 * 在 API 27 以下的 Android 版本设置 `lyricon` 时，原生端会按降级逻辑实际保存为
	 * `superlyric`。
	 */
	statusBarLyricsProvider: string
	/** SuperLyric 状态栏 API 在当前设备上是否报告为可用。 */
	readonly isSuperLyricApiEnabled: boolean
	/** 当前 Lyricon 后端在设备上是否可用；API 27 以下始终为 false。 */
	readonly isLyriconApiEnabled: boolean
	/** 当前 Android 系统是否为受支持的魅族/Flyme 状态栏歌词环境。 */
	readonly isMeizuStatusBarLyricsApiEnabled: boolean

	/** 试听只使用原曲地址和缓存标识，所有时间均为原曲绝对毫秒。 */
	previewPlay(
		source: Pick<Track, 'id' | 'sourceKey' | 'url' | 'duration'>,
		requestId: string,
		startMs: number,
		endMs: number,
		loop: boolean,
	): Promise<void>
	previewPause(requestId: string): Promise<void>
	/** 请求已失效时返回 -1。 */
	previewPosition(requestId: string): Promise<number>
	previewRelease(requestId: string): Promise<void>

	/** 返回当前播放位置，单位为秒。 */
	getPosition(): Promise<number>
	/** 返回当前曲目时长，单位为秒；当 Media3 的时长未设置时返回 `0`。 */
	getDuration(): Promise<number>
	/** 返回当前已缓冲到的播放位置，单位为秒。 */
	getBuffered(): Promise<number>

	/** 仅 Android：当前这首结尾的过渡 */
	getTransitionInfo(): Promise<TransitionInfo>
	/** 仅 Android：过渡历史的一页（从新到旧），JSON 数组文本，元素见 TransitionHistoryRecord */
	getTransitionHistory(limit: number, offset: number): Promise<string>
	/** 仅 Android：过渡历史总条数和按 outcome 的条数 */
	getTransitionCounts(): Promise<TransitionHistoryCounts>
	/** 仅 Android：最近一条过渡记录的单行 JSON，没有时 null */
	getLastTransitionRecord(): Promise<string | null>
	/** 仅 Android：清空过渡历史 */
	clearTransitionHistory(): Promise<void>
	/** 仅 Android：分析结果磁盘缓存的统计 */
	getAnalysisStats(): Promise<AnalysisStats>
	/** 仅 Android：一首歌的风格和最像的歌，各取前 limit 个 */
	getSoundProfile(mediaId: string, limit: number): Promise<SoundProfile>
	/** 仅 Android：清空分析结果（内存和磁盘），之后的歌重新分析 */
	clearAnalysisCache(): Promise<void>

	/** 仅 Android：用户对这次过渡的选择；过渡已经开始时返回 false */
	setTransitionChoice(choice: TransitionChoice): Promise<boolean>
	/** 返回原生播放器当前是否正在播放。 */
	getIsPlaying(): Promise<boolean>
	/** 返回当前 Media3 物理队列索引。 */
	getCurrentIndex(): Promise<number>
	/** 返回当前曲目元数据；没有选中媒体项时返回 `null`。 */
	getCurrentTrack(): Promise<Track | null>
	/** 原位替换队列中同 id 的项。返回当前项是否匹配，匹配时回到起点并保留播放或暂停状态。 */
	replaceCurrentTrack(track: Track): Promise<boolean>
	/** 返回 Android 随机播放管理器维护的已持久化随机播放偏好。 */
	getShuffleMode(): Promise<boolean>
	/**
	 * 按物理队列索引返回曲目。
	 *
	 * 索引无效时返回 `null`。
	 */
	getIndexTrack(index: number): Promise<Track | null>
	/** 返回当前重复模式，取值使用导出的 `RepeatMode`。 */
	getRepeatMode(): Promise<RepeatMode>
	/**
	 * 返回当前曲目的上一首和下一首，考虑循环模式与随机播放。
	 *
	 * 没有上一首/下一首时对应字段为 `null`。
	 */
	getAdjacentTracks(): Promise<{ previous: Track | null; next: Track | null }>
	/** 保存原生 Bilibili 网络请求使用的 Cookie。 */
	setBilibiliCookie(cookie: string): void
	/**
	 * 开始或恢复播放。
	 *
	 * 如果播放已经结束，原生端会先跳回开头再播放。如果播放器处于 idle 且队列非空，
	 * 原生端会先 prepare。
	 */
	play(): Promise<void>
	/** 暂停播放，不清空队列，也不改变当前播放位置。 */
	pause(): Promise<void>
	/** 清空原生播放队列中的所有媒体项。 */
	clear(): Promise<void>
	/**
	 * 跳转到 `index` 对应曲目的开头。
	 *
	 * 随机播放开启时，`index` 会被解释为随机播放遍历顺序中的逻辑索引，
	 * 与 `getQueue()` 返回的顺序一致。
	 */
	skipTo(index: number): Promise<void>
	/**
	 * 如果存在下一首，则跳转到下一首。
	 *
	 * 在单曲循环模式下，Android 会从最后一首回绕到第一首。
	 */
	skipToNext(): Promise<void>
	/**
	 * 如果存在上一首，则跳转到上一首。
	 *
	 * 在单曲循环模式下，Android 会从第一首回绕到最后一首。
	 */
	skipToPrevious(): Promise<void>
	/** 在当前曲目内跳转；`seconds` 会在原生端转换为毫秒。 */
	seekTo(seconds: number): Promise<void>
	/** 设置重复模式；Android 会把未知数字值当作 `RepeatMode.OFF` 处理。 */
	setRepeatMode(mode: RepeatMode): Promise<void>
	/**
	 * 开启或关闭随机播放。
	 *
	 * 如果 Android 服务尚未绑定，偏好会先持久化，之后由服务恢复播放器状态时读取。
	 */
	setShuffleMode(enabled: boolean): Promise<void>
	/**
	 * 返回播放队列。
	 *
	 * 随机播放开启时，Android 会按随机播放的逻辑遍历顺序返回队列，
	 * 让 UI 看到实际接下来会播放的顺序。
	 */
	getQueue(): Promise<Track[]>
	/** 返回播放队列长度；只关心队列是否为空或长度时用它，避免读回整个队列。 */
	getQueueSize(): Promise<number>
	/**
	 * 仅供原生桥接使用：以 JSON 字符串返回 `getQueue()` 的结果（仅 Android）。
	 *
	 * 大队列时逐个对象转换成 JS 值非常慢，JS 业务代码应使用 `getQueue`。
	 */
	getQueueJsonInternal(): Promise<string>
	/**
	 * 保持当前曲目不变，反转其后的待播放队列。
	 *
	 * 随机播放开启时不会改变队列。
	 */
	reverseRemainingQueue(): Promise<void>
	/**
	 * 将曲目追加到队列末尾。
	 *
	 * `clearQueue` 为 true 时会先清空现有队列。`startFromId` 命中本次追加的曲目时，
	 * 原生端会跳转到该新插入曲目，prepare 播放器并开始播放。
	 */
	addToEnd(
		tracks: Track[],
		startFromId?: string,
		clearQueue?: boolean,
	): Promise<void>
	/**
	 * 仅供原生桥接使用：与 `addToEnd` 相同，但曲目以 JSON 字符串传入（仅 Android）。
	 *
	 * JS 业务代码应使用 `addToEnd`。
	 */
	addToEndJsonInternal(
		tracksJson: string,
		startFromId?: string,
		clearQueue?: boolean,
	): Promise<void>
	/**
	 * 将 `track` 放到当前曲目之后。
	 *
	 * 如果队列中已经存在同一曲目，会移动已有项而不是重复添加；当前正在播放的同一曲目不会被移动。
	 * 随机播放模式下也会同步更新遍历顺序，让该曲目成为逻辑上的下一首。
	 */
	/**
	 * 原生 Sentry SDK 初始化完成后调用：把 SDK 初始化之前产生的播放器状态（context、tag）补写到原生 scope。
	 */
	syncTelemetry(): void
	playNext(track: Track): Promise<void>
	/**
	 * 按索引移除队列项。
	 *
	 * 随机播放开启时，`index` 会被解释为随机播放遍历顺序中的逻辑索引。
	 */
	removeTrack(index: number): Promise<void>
	/** 将队列项从 fromIndex 移到 toIndex；索引与 getQueue() 的顺序一致。 */
	moveTrack(fromIndex: number, toIndex: number): Promise<void>
	/**
	 * 启动或替换睡眠定时器。
	 *
	 * 到点时立即暂停播放。非正数时长会取消定时器。
	 */
	setSleepTimer(durationMs: number): Promise<void>
	/** 到点后等待当前曲目自然结束。 */
	setSleepTimerAfterTrack?(durationMs: number): Promise<void>
	getSleepTimerState?(): Promise<{
		endAt: number
		finishTrack: boolean
		waiting: boolean
	} | null>
	/**
	 * 返回睡眠定时器结束的 wall-clock 时间戳，单位为毫秒。
	 *
	 * 没有仍在未来触发的定时器时返回 `null`。
	 */
	getSleepTimerEndTime(): Promise<number | null>
	/** 取消当前睡眠定时器；没有定时器时不做任何事。 */
	cancelSleepTimer(): Promise<void>
	/** 将单个曲目加入 Media3 离线下载队列。 */
	downloadTrack(track: Track): Promise<void>
	/**
	 * 移除下载任务及其本地缓存封面。
	 *
	 * 移除操作会异步发送给 Media3 DownloadService。
	 */
	removeDownload(id: string): Promise<void>
	/** 批量移除下载任务及其本地缓存封面。 */
	removeDownloads(ids: string[]): Promise<void>
	/** 将多个曲目加入 Media3 离线下载队列。 */
	multiDownload(tracks: Track[]): Promise<void>
	/** 清除已停止下载的 stop reason，让 Media3 可以继续下载。 */
	resumeDownload(id: string): Promise<void>
	/** 重新添加曲目下载请求，让 Media3 可以重试失败任务。 */
	retryDownload(track: Track): Promise<void>
	/** 设置 Media3 下载任务的最大并行数量。 */
	setDownloadMaxParallelTasks(maxParallelTasks: number): Promise<void>
	/** 设置是否允许与其他软件同时播放（Android）。默认关闭，打开后音频不会因其他应用而暂停。 */
	setAllowSimultaneousPlayback(enabled: boolean): Promise<void>
	/** 移除所有下载任务以及全部本地缓存封面。 */
	removeAllDownloads(): Promise<void>
	/** 清空 Media3 在线播放 LRU 缓存。其他缓存由 `@bbplayer/native` 负责清理。 */
	clearPlaybackCache(): Promise<void>
	/** 返回 Media3 在线播放 LRU 缓存的命中、淘汰等运行统计（仅 Android）。 */
	getPlaybackCacheStats(): Promise<PlaybackCacheStats>
	/** 清零在线播放 LRU 缓存的运行统计（仅 Android）。 */
	resetPlaybackCacheStats(): Promise<void>
	/** 返回 Media3 DownloadManager 当前已知的全部任务。 */
	getDownloads(): Promise<DownloadTask[]>
	/** 返回所有已完成的下载任务。 */
	getCompletedDownloadTasks(): Promise<DownloadTask[]>
	/**
	 * 返回指定 id 对应的下载状态。
	 *
	 * 不存在的 id 会从返回结果中省略。
	 */
	getDownloadStatusByIds(ids: string[]): Promise<Record<string, DownloadState>>
	/** 移除所有未完成的 Media3 下载任务；已完成下载会保留。 */
	clearUncompletedDownloadTasks(): Promise<void>
	/** 返回所有未完成的 Media3 下载任务。 */
	getUncompletedDownloadTasks(): Promise<DownloadTask[]>
	/**
	 * 启动一次后台补齐封面的流程，为已完成下载补下载缺失封面文件。
	 *
	 * Promise 会返回本次发现的待下载封面数量。进度和失败信息通过
	 * `onCoverDownloadProgress` 事件上报。
	 */
	downloadMissingCovers(): Promise<number>
	/** 返回已下载封面的本地 `file://` URI；不存在时返回 `null`。 */
	getDownloadedCoverUri(trackId: string): string | null
	/**
	 * 将已下载曲目导出到持久化授权的 document-tree URI。
	 *
	 * 进度和错误通过 `onExportProgress` 事件上报；Promise 在导出任务被调度后 resolve。
	 */
	exportDownloads(
		ids: string[],
		destinationUri: string,
		filenamePattern: string | null,
		embedLyrics: boolean,
		convertToLrc: boolean,
		cropCoverArt: boolean,
	): Promise<void>
	/**
	 * 打开 Android 目录选择器并返回选中的 tree URI。
	 *
	 * Android 会在返回前尝试持久化读写权限。用户取消选择或 React context 不可用时返回
	 * `null`。
	 */
	selectDirectory(): Promise<string | null>
	/** 返回 Android 当前是否可以处理 `ACTION_OPEN_DOCUMENT_TREE`。 */
	isDirectoryPickerAvailable(): Promise<boolean>
	/** 返回 Android 悬浮窗权限当前是否已授予。 */
	checkOverlayPermission(): Promise<boolean>
	/**
	 * 在缺少权限时打开 Android 悬浮窗权限设置页。
	 *
	 * 该方法不会等待用户完成授权。
	 */
	requestOverlayPermission(): Promise<void>
	/** 当 Android 服务可用时显示桌面悬浮歌词。 */
	showDesktopLyrics(): Promise<void>
	/** 当 Android 服务可用时隐藏桌面悬浮歌词。 */
	hideDesktopLyrics(): Promise<void>
	/** 临时隐藏 Android 桌面歌词，不修改用户开关；传入 false 恢复显示。 */
	setDesktopLyricsSuppressed(suppressed: boolean): Promise<void>
	/**
	 * 仅供原生桥接使用的歌词入口。
	 *
	 * JS 业务代码应使用 `setLyrics`，由它负责序列化 `LyricsData`，并默认分发给桌面、
	 * 状态栏和车机歌词消费者。
	 */
	setLyricsInternal(
		lyricsJson: string,
		consumers: LyricConsumer[],
	): Promise<void>
	/**
	 * 软清理所有歌词消费者。
	 *
	 * Android 会临时隐藏 overlay，但保留已持久化的用户偏好，因此之后重新收到歌词时，
	 * 已启用的消费者可以再次显示。
	 */
	clearOverlays(): Promise<void>
	/** 设置原生播放倍速。 */
	setPlaybackSpeed(speed: number): Promise<void>
	/** 返回当前原生播放倍速。 */
	getPlaybackSpeed(): Promise<number>
	getCurrentAudioQuality(): Promise<AudioQualityInfo | null>
	reloadCurrentTrackForQualityChange(): Promise<ReloadAudioQualityResult>
	/** 查询设备播放杜比全景声的能力（Android） */
	getDolbySupport(): Promise<DolbySupportInfo>
	/**
	 * 触发原生播放错误路径，用于调试错误处理。
	 *
	 * 该调试钩子目前由 iOS 模块实现；Android 没有定义同名原生方法。
	 */
	debugTriggerError(): Promise<void>
	/**
	 * 将最新原生频谱数据复制到 `destination`。
	 *
	 * 建议复用长度为 `SPECTRUM_SIZE` 的 `Float32Array`，避免在动画循环中反复分配。
	 */
	updateSpectrumData(destination: Float32Array): void
	/**
	 * 当前是否在直通播放（压缩音频原样交给外接设备解码）。直通时拿不到 PCM，频谱不会有数据。
	 */
	isSpectrumPassthrough(): boolean
	/**
	 * 获取音频播放的调试信息（格式、解码器、AudioTrack、网络等），用于调试页展示。
	 *
	 * 返回按分组整理好的字符串；iOS 暂未实现，返回空数组。
	 */
	getAudioDebugInfo(): Promise<AudioDebugSection[]>
	/** 返回原生均衡器当前设置。 */
	getEqualizerSettings(): Promise<EqualizerSettings>
	/** 开关均衡器，其余设置保持原生当前状态。 */
	setEqualizerEnabled(enabled: boolean): Promise<EqualizerSettings>
	/** 应用预设的增益与前置增益并标记为当前预设，开关与限幅器保持不变。 */
	applyEqualizerPreset(
		presetId: string,
		preampDb: number,
		gainsDb: number[],
	): Promise<EqualizerSettings>
	/** 当前预设仍为 `presetId` 时把它清空（标记为自定义），否则不做修改。 */
	clearEqualizerActivePreset(presetId: string): Promise<EqualizerSettings>
	/**
	 * 设置单个频段的增益（dB），并把当前预设标记为自定义。
	 *
	 * 频段索引越界时不会修改任何设置，直接返回当前状态。
	 */
	setEqualizerBandGain(
		bandIndex: number,
		gainDb: number,
	): Promise<EqualizerSettings>
	/** 设置均衡器前置增益（dB），并把当前预设标记为自定义。 */
	setEqualizerPreamp(preampDb: number): Promise<EqualizerSettings>
	/** 开关软限幅器，并返回应用后的状态。 */
	setEqualizerLimiterEnabled(enabled: boolean): Promise<EqualizerSettings>
	/** 把所有频段与前置增益归零，保留开关与限幅器状态。 */
	resetEqualizer(): Promise<EqualizerSettings>
	/** 返回用户自定义均衡器预设的 JSON 字符串。 */
	getCustomEqualizerPresetsJson(): Promise<string>
	/** 覆盖用户自定义均衡器预设的 JSON 字符串。 */
	setCustomEqualizerPresetsJson(presetsJson: string): Promise<void>
	/**
	 * 从 `uris` 中筛出原生 LRU 缓存当前已知的完整缓存 URI。
	 *
	 * 缓存状态由 Android 缓存监听器异步维护。
	 */
	getLruCachedUris(uris: string[]): string[]
	/**
	 * 导出所有 Orpheus 原生配置数据。
	 *
	 * 返回包含 `playerQueue`（播放器队列 store 的配置键）和
	 * `loudness`（所有已计算响度数据）的对象。Android 还会带上
	 * `loudnessTruePeak`（真峰值，用来限制响度均衡能提升多少）。
	 */
	exportData(): {
		playerQueue: Record<string, boolean | string | number>
		loudness: Record<string, number>
		loudnessTruePeak?: Record<string, number>
	}
	/**
	 * 批量导入 Orpheus 原生配置数据。
	 *
	 * 接受与 `exportData()` 返回结构相同的对象。
	 */
	importData(data: {
		playerQueue: Record<string, boolean | string | number>
		loudness: Record<string, number>
		loudnessTruePeak?: Record<string, number>
	}): void
}

const NativeModuleInstance = requireNativeModule<NativeOrpheusModule>('Orpheus')

type PublicOrpheusModule = Omit<
	NativeOrpheusModule,
	'setLyricsInternal' | 'getQueueJsonInternal' | 'addToEndJsonInternal'
> & {
	/**
	 * 将已解析歌词提交给原生消费者。
	 *
	 * 默认会分发给桌面悬浮歌词、状态栏歌词和车机媒体元数据消费者。传入 `consumers`
	 * 可以只更新指定目标。
	 */
	setLyrics(data: LyricsData, consumers?: LyricConsumer[]): Promise<void>
}

/**
 * Orpheus 模块的包装对象，提供更好的类型支持和便捷方法。
 */
export const Orpheus = NativeModuleInstance as unknown as PublicOrpheusModule

Orpheus.setLyrics = async (
	data: LyricsData,
	consumers: LyricConsumer[] = ['desktop', 'statusBar', 'car'],
) => {
	return await NativeModuleInstance.setLyricsInternal(
		JSON.stringify(data),
		consumers,
	)
}

// 大队列时 expo 逐个对象、逐个字段地转换 Track 非常慢，Android 上改为整体传一个 JSON 字符串
if (Platform.OS === 'android') {
	Orpheus.getQueue = async () => {
		const queueJson = await NativeModuleInstance.getQueueJsonInternal()

		// SAFETY: 原生端用 kotlinx 序列化 TrackRecord 生成该数组，字段与 Track 一一对应
		return JSON.parse(queueJson) as Track[]
	}

	Orpheus.addToEnd = async (
		tracks: Track[],
		startFromId?: string,
		clearQueue?: boolean,
	) => {
		return await NativeModuleInstance.addToEndJsonInternal(
			JSON.stringify(tracks),
			startFromId,
			clearQueue,
		)
	}
}

export interface AudioDebugSection {
	title: string
	items: { label: string; value: string }[]
}

export const SPECTRUM_SIZE = 512

export enum DownloadState {
	QUEUED = 0,
	STOPPED = 1,
	DOWNLOADING = 2,
	COMPLETED = 3,
	FAILED = 4,
	REMOVING = 5,
	RESTARTING = 7,
}

export interface DownloadTask {
	id: string
	state: DownloadState
	percentDownloaded: number
	bytesDownloaded: number
	contentLength: number
	track?: Track
}

/** Media3 在线播放 LRU 缓存的运行统计（仅 Android）。 */
export interface PlaybackCacheStats {
	/** 当前缓存占用字节数。 */
	cacheSizeBytes: number
	/** 缓存上限字节数。 */
	maxSizeBytes: number
	/** 当前缓存条目数。 */
	entryCount: number
	/** 本轮累计统计的起始时间（epoch ms）。 */
	startedAtEpochMs: number
	/** 命中缓存读取的字节数、次数（自统计开始起）。 */
	hitBytes: number
	hitCount: number
	/** 缓存未命中、实际走网络读取的字节数。 */
	networkBytes: number
	/** 缓存不可用而绕过缓存的次数。 */
	cacheIgnoredCount: number
	/** LRU 淘汰的字节数、次数。 */
	evictedBytes: number
	evictionCount: number
}
