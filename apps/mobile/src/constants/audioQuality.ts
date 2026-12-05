import type {
	AudioQualityInfo,
	AudioQualityPreference,
	DolbySupportLevel,
} from '@bbplayer/orpheus'

export interface AudioQualityOption {
	value: AudioQualityPreference
	label: string
	badge: string
	description: string
}

export interface ActualAudioQualityDescription {
	title: string
	subtitle?: string
}

const AUDIO_QUALITY_BY_PREFERENCE = {
	low: {
		value: 'low',
		label: '省流',
		badge: '64k',
		description: '最省流量，能听个响。',
	},
	standard: {
		value: 'standard',
		label: '标准',
		badge: '132k',
		description: '普通耳机够用。',
	},
	high: {
		value: 'high',
		label: '高品',
		badge: '192k',
		description: '音质和流量兼顾，推荐。',
	},
	hires: {
		value: 'hires',
		label: 'Hi-Res 无损',
		badge: '无损',
		description: '无损音质，需要大会员。',
	},
	dolby: {
		value: 'dolby',
		label: '杜比全景声',
		badge: '杜比',
		description: '空间音频，需要大会员，设备也要支持。',
	},
} satisfies Record<AudioQualityPreference, AudioQualityOption>

export const AUDIO_QUALITY_OPTIONS = [
	AUDIO_QUALITY_BY_PREFERENCE.low,
	AUDIO_QUALITY_BY_PREFERENCE.standard,
	AUDIO_QUALITY_BY_PREFERENCE.high,
	AUDIO_QUALITY_BY_PREFERENCE.hires,
	AUDIO_QUALITY_BY_PREFERENCE.dolby,
] satisfies readonly AudioQualityOption[]

/**
 * B 站账号权限等级
 */
export type BilibiliAccountTier = 'guest' | 'logged_in' | 'vip'

/**
 * 各权限等级可用的音质档位
 */
const ACCOUNT_TIER_QUALITIES: Record<
	BilibiliAccountTier,
	readonly AudioQualityPreference[]
> = {
	guest: ['low', 'standard'],
	logged_in: ['low', 'standard', 'high'],
	vip: ['low', 'standard', 'high', 'hires', 'dolby'],
}

interface BilibiliNavInfoLike {
	isLogin?: boolean
	vipStatus?: number
	vip?: { status?: number } | null
}

/**
 * 根据登录态与导航信息解析账号权限等级
 */
export function resolveBilibiliAccountTier(params: {
	hasCookie: boolean
	navInfo?: BilibiliNavInfoLike | null
}): BilibiliAccountTier {
	const { hasCookie, navInfo } = params

	if (!hasCookie) {
		return 'guest'
	}

	if (navInfo == null) {
		return 'logged_in'
	}

	if (navInfo.isLogin === false) {
		return 'guest'
	}

	if (navInfo.vipStatus === 1 || navInfo.vip?.status === 1) {
		return 'vip'
	}

	return 'logged_in'
}

/**
 * 过滤出账号权限与当前曲目真实可用音轨都支持的音质档位
 */
export function getVisibleAudioQualityOptions(params: {
	accountTier: BilibiliAccountTier
	availableQualities?: readonly AudioQualityPreference[] | null
	isFromDownloadCache?: boolean
}): readonly AudioQualityOption[] {
	const { accountTier, availableQualities, isFromDownloadCache } = params

	const accountQualities = ACCOUNT_TIER_QUALITIES[accountTier]

	const trackQualities =
		isFromDownloadCache === true ||
		availableQualities == null ||
		availableQualities.length === 0
			? null
			: new Set<AudioQualityPreference>(availableQualities)

	const matchedQualities = trackQualities
		? accountQualities.filter((quality) => trackQualities.has(quality))
		: accountQualities

	const visibleQualities =
		matchedQualities.length > 0 ? matchedQualities : accountQualities

	return AUDIO_QUALITY_OPTIONS.filter((option) =>
		visibleQualities.includes(option.value),
	)
}

/**
 * 设备不能完整播放杜比全景声时给杜比档位的说明。
 * 返回 disabled 时该档位不可选：只能 FFmpeg 软解，听到的是 5.1 下混，原生层会改按 Hi-Res 请求
 */
export function getDolbyOptionNotice(
	level: DolbySupportLevel | null,
): { disabled: boolean; text: string } | null {
	if (level === 'none') {
		return {
			disabled: true,
			text: '这台设备不支持杜比全景声，不能选。',
		}
	}

	if (level === 'dolby') {
		return {
			disabled: false,
			text: '这台设备能播杜比音频，但不一定有空间效果。',
		}
	}

	return null
}

/**
 * 获取当前账号权限下关于隐藏档位的简短提示
 */
export function getAudioQualityAccessHint(
	accountTier: BilibiliAccountTier,
): string | null {
	if (accountTier === 'guest') {
		return '登录 B 站后可选高品及以上'
	}

	if (accountTier === 'logged_in') {
		return '开通大会员后可选 Hi-Res 无损和杜比全景声'
	}

	return null
}

const NORMAL_STREAM_PREFERENCES = new Map<number, AudioQualityPreference>([
	[30216, 'low'],
	[30232, 'standard'],
	[30280, 'high'],
])

const FALLBACK_HINT = '这首没有所选音质，已自动换成能用的最高档'

const SPECTRUM_HINT =
	'开着频谱时只能放普通音质，关掉频谱后下一首起按所选音质播放'

interface ActualKindDescription {
	title: string
	detail?: string
}

export function getAudioQualityOption(
	preference: AudioQualityPreference | undefined,
): AudioQualityOption {
	const option = preference
		? AUDIO_QUALITY_BY_PREFERENCE[preference]
		: undefined

	return option ?? AUDIO_QUALITY_BY_PREFERENCE.high
}

export function formatAudioQualityLabel(
	preference: AudioQualityPreference,
): string {
	const option = getAudioQualityOption(preference)

	if (option.label.includes(option.badge)) {
		return option.label
	}

	return `${option.label} (${option.badge})`
}

function formatBandwidth(bandwidth: number | null): string | undefined {
	if (bandwidth === null || bandwidth <= 0) {
		return undefined
	}

	const kbps = Math.round(bandwidth / 1000)

	return kbps > 0 ? `约 ${kbps} kbps` : undefined
}

function describeActualKind(info: AudioQualityInfo): ActualKindDescription {
	const bandwidth = formatBandwidth(info.bandwidth)

	if (info.actualKind === 'dolby') {
		return { title: '杜比全景声', detail: bandwidth }
	}

	if (info.actualKind === 'hires') {
		return { title: 'Hi-Res 无损', detail: bandwidth }
	}

	if (info.actualKind === 'durl') {
		return { title: '普通音质', detail: '这个视频只有一种音质' }
	}

	if (info.actualKind === 'unknown') {
		return { title: '识别中', detail: '稍等一下' }
	}

	const preference =
		info.actualStreamId === null
			? undefined
			: NORMAL_STREAM_PREFERENCES.get(info.actualStreamId)

	if (preference) {
		const option = AUDIO_QUALITY_BY_PREFERENCE[preference]

		return { title: `${option.label} ${option.badge}`, detail: bandwidth }
	}

	return { title: '普通音质', detail: bandwidth }
}

const DOWNLOADED_HINT = '改音质不影响这首'

function formatCodecName(codecs: string | null): string | undefined {
	const probe = codecs?.toLowerCase() ?? ''

	if (probe.includes('mp4a') || probe.includes('aac')) return 'AAC'

	if (probe.includes('flac')) return 'FLAC'

	if (probe.includes('ec-3') || probe.includes('eac3')) return 'E-AC-3'

	return undefined
}

/**
 * 下载时记下了实际音轨就照常显示档位；升级前下好的没有记录，
 * Hi-Res / 杜比能从解码格式认出来，AAC 分不出档位，只显示编码
 */
function describeDownloaded(
	info: AudioQualityInfo,
): ActualAudioQualityDescription {
	if (info.actualKind === 'local') {
		const codec = formatCodecName(info.codecs)

		return {
			title: codec ? `已下载 · ${codec}` : '已下载',
			subtitle: `播放的是下载好的文件，${DOWNLOADED_HINT}`,
		}
	}

	const detail = describeActualKind(info)

	const notes = [detail.detail, DOWNLOADED_HINT].filter(
		(note): note is string => note !== undefined,
	)

	return { title: `已下载 · ${detail.title}`, subtitle: notes.join(' · ') }
}

/**
 * @param currentPreference 当前的音质偏好。音质按曲目固定在开始加载时的偏好上，
 * 在设置页改了默认档位后，正在播放的这首仍是旧档位，需要说明一下
 * @param spectrumEnabled 现在是否开着频谱。iOS 开着频谱时放的是 MP4，关掉后这首仍是 MP4，说明要跟着变
 */
export function formatActualAudioQuality(
	info: AudioQualityInfo | null,
	currentPreference?: AudioQualityPreference,
	spectrumEnabled = true,
): ActualAudioQualityDescription | null {
	if (info === null) {
		return null
	}

	if (info.actualKind === 'local' || info.isFromDownloadCache) {
		return describeDownloaded(info)
	}

	// iOS 的频谱只能从 MP4 里取音频数据，这时不是视频没有所选音质。
	// 原因是加载这首时定下的，频谱之后关掉了，这首照旧是 MP4，下一首才换
	if (info.fallbackReason === 'spectrum') {
		if (spectrumEnabled) {
			return { title: '普通音质', subtitle: SPECTRUM_HINT }
		}

		const next =
			currentPreference === undefined
				? '所选音质'
				: `「${getAudioQualityOption(currentPreference).label}」`

		return {
			title: '普通音质',
			subtitle: `这首是开着频谱时加载的，只能放普通音质，下一首起用${next}`,
		}
	}

	const detail = describeActualKind(info)
	const notes: string[] = []

	if (detail.detail) {
		notes.push(detail.detail)
	}

	if (info.isFallback) {
		notes.push(FALLBACK_HINT)
	}

	if (
		currentPreference !== undefined &&
		info.preferredQuality !== currentPreference
	) {
		notes.push(
			`这首仍按「${getAudioQualityOption(info.preferredQuality).label}」播放，下一首起用「${getAudioQualityOption(currentPreference).label}」`,
		)
	}

	return {
		title: detail.title,
		subtitle: notes.length > 0 ? notes.join(' · ') : undefined,
	}
}

export function resolveActualAudioQualityPreference(
	info: AudioQualityInfo | null,
): AudioQualityPreference | null {
	if (info === null) {
		return null
	}

	if (info.actualKind === 'dolby') {
		return 'dolby'
	}

	if (info.actualKind === 'hires') {
		return 'hires'
	}

	if (info.isFromDownloadCache || info.actualStreamId === null) {
		return null
	}

	if (info.actualKind !== 'normal') {
		return null
	}

	return NORMAL_STREAM_PREFERENCES.get(info.actualStreamId) ?? null
}

export interface AudioQualityReadVersion {
	begin: () => number
	invalidate: () => void
	isCurrent: (token: number) => boolean
}

export function createAudioQualityReadVersion(): AudioQualityReadVersion {
	let version = 0

	return {
		begin: () => {
			version += 1

			return version
		},
		invalidate: () => {
			version += 1
		},
		isCurrent: (token) => token === version,
	}
}

export function shouldSkipAudioQualitySwitch(params: {
	preference: AudioQualityPreference
	next: AudioQualityPreference
	actualQuality: AudioQualityInfo | null
}): boolean {
	const { preference, next, actualQuality } = params
	const actualPreference = resolveActualAudioQualityPreference(actualQuality)

	if (actualPreference !== next) {
		return false
	}

	const isDegraded =
		actualQuality?.isFallback === true || actualPreference !== preference

	return !isDegraded
}

export type AudioQualityEventOutcome = 'awaiting' | 'applied' | 'fallback'

export function resolveAudioQualityEventOutcome(
	info: AudioQualityInfo,
	pending: AudioQualityPreference,
): AudioQualityEventOutcome {
	const actualPreference = resolveActualAudioQualityPreference(info)

	if (actualPreference !== null) {
		return actualPreference === pending ? 'applied' : 'fallback'
	}

	// 还没拿到解析结果（unknown）或者读的是离线文件（local）时继续等；
	// durl、未知音轨 id 之类拿到了结果却对不上任何档位的，按降级处理，不然会一直等到超时
	if (
		info.isFromDownloadCache ||
		info.actualKind === 'unknown' ||
		info.actualKind === 'local'
	) {
		return 'awaiting'
	}

	return 'fallback'
}

export function resolveSelectedAudioQualityPreference(
	preference: AudioQualityPreference,
	options: readonly AudioQualityOption[],
): AudioQualityPreference {
	if (options.length === 0) {
		return preference
	}

	if (options.some((option) => option.value === preference)) {
		return preference
	}

	const targetIndex = AUDIO_QUALITY_OPTIONS.findIndex(
		(option) => option.value === preference,
	)

	let selected = options[0]
	let selectedDistance = Number.POSITIVE_INFINITY

	for (const option of options) {
		const index = AUDIO_QUALITY_OPTIONS.findIndex(
			(item) => item.value === option.value,
		)

		const distance = Math.abs(index - targetIndex)

		if (distance < selectedDistance) {
			selected = option
			selectedDistance = distance
		}
	}

	return selected.value
}

function formatMegabytes(bytes: number): string {
	const mb = bytes / (1024 * 1024)

	return mb >= 100 ? mb.toFixed(0) : mb.toFixed(1)
}

/**
 * 按 B 站标注的平均码率 × 时长估算每档大小，例如「约 6.2 MB · 192 kbps」。
 * 没有时长时只给码率
 */
export function estimateAudioQualitySizes(params: {
	info: AudioQualityInfo | null
	durationSeconds: number
}): Partial<Record<AudioQualityPreference, string>> {
	const { info, durationSeconds } = params

	const result: Partial<Record<AudioQualityPreference, string>> = {}

	if (info === null || info.isFromDownloadCache) {
		return result
	}

	const bandwidths = info.qualityBandwidths ?? {}

	for (const { value: preference } of AUDIO_QUALITY_OPTIONS) {
		const bandwidth = bandwidths[preference]

		if (bandwidth === undefined || bandwidth <= 0) continue

		const kbps = Math.round(bandwidth / 1000)

		if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
			result[preference] = `${kbps} kbps`
			continue
		}

		const bytes = (bandwidth * durationSeconds) / 8
		result[preference] = `约 ${formatMegabytes(bytes)} MB · ${kbps} kbps`
	}

	return result
}
