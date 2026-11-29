import type { AudioDebugSection } from '@bbplayer/orpheus'

/**
 * 把 `Orpheus.getAudioDebugInfo()` 返回的分组字符串整理成播放状态页要用的结构。
 *
 * 原生层（AudioDebugTracker.snapshot）只给格式化好的文案，这里按分组标题和标签取值，
 * 那边改了标题或标签时要同步改这里。取不到的值一律当作没有，不会抛错。
 */

/** ok：原样通过；dsp：声音被处理过；warn：需要留意；err：出了问题 */
export type StatusTone = 'ok' | 'dsp' | 'warn' | 'err'

export type PlaybackStateKind =
	| 'playing'
	| 'paused'
	| 'buffering'
	| 'ended'
	| 'idle'

/** 处理环节里可以单独设置的一项，播放状态页上一行一个，点击跳到对应的设置 */
export interface ChainItem {
	key: 'loudness' | 'equalizer' | 'speed'
	label: string
	value: string
	/** 这一项正在改变声音 */
	active: boolean
}

export interface ChainNode {
	key: 'source' | 'decode' | 'dsp' | 'output' | 'device'
	name: string
	icon: string
	main: string
	sub: string[]
	/** 有分项时页面上逐行显示分项，不再显示 main */
	items?: ChainItem[]
	tone: StatusTone
}

export interface StatusAlert {
	/** 同一类提示的固定标识，用来记住用户关掉了哪条 */
	id: string
	/**
	 * 累计次数。用户关掉后，次数再涨才重新出现；
	 * 按条件触发的提示（网速、全景声）固定为 1
	 */
	count: number
	tone: 'warn' | 'err'
	title: string
	text?: string
}

export interface StatusVerdict {
	tone: StatusTone
	text: string
}

export interface PlaybackStatus {
	state: PlaybackStateKind
	positionMs: number | null
	durationMs: number | null
	bufferedAheadMs: number | null
	/** 格式规格：编码、采样率、声道、码率，缺的项不出现 */
	spec: string[]
	codec: string | null
	bitrateBps: number | null
	bandwidthBps: number | null
	underruns: number
	errors: number
	isFullyCached: boolean
	isPassthrough: boolean
	chain: ChainNode[]
	/** 全部提示，包括用户关掉的；显示前用 isAlertDismissed 过滤 */
	alerts: StatusAlert[]
	/** 只看没被关掉的提示 */
	verdict: StatusVerdict
}

const MISSING = '—'

/** 原生调试面板在杜比音轨跳过响度均衡时给的文字，见 AudioDebugTracker */
const DOLBY_LOUDNESS_SKIPPED = '杜比音轨不调整'

/** 领先播放位置不足这个值且网速不够时提示网速跟不上 */
const LOW_BUFFER_MS = 5000

type Lookup = (section: string, label: string) => string | undefined

function createLookup(sections: AudioDebugSection[]): Lookup {
	const map = new Map<string, string>()

	for (const section of sections) {
		for (const item of section.items) {
			map.set(`${section.title}\u0000${item.label}`, item.value)
		}
	}

	return (section, label) => {
		const value = map.get(`${section}\u0000${label}`)?.trim()

		return value === undefined || value === '' || value === MISSING
			? undefined
			: value
	}
}

/** "1.21 Mbps" / "312 kbps" → bit/s */
export function parseBitrate(text: string | undefined): number | null {
	const match = text?.match(/([\d.]+)\s*(Mbps|kbps)/i)

	if (!match) return null

	const value = Number(match[1])

	if (!Number.isFinite(value)) return null

	return match[2].toLowerCase() === 'mbps' ? value * 1_000_000 : value * 1000
}

/** "2:14" → 毫秒 */
export function parseClock(text: string | undefined): number | null {
	const match = text?.trim().match(/^(\d+):(\d{2})$/)

	if (!match) return null

	return (Number(match[1]) * 60 + Number(match[2])) * 1000
}

function parseIntSafe(text: string | undefined): number {
	const value = Number.parseInt(text ?? '', 10)

	return Number.isFinite(value) ? value : 0
}

function parseFloatSafe(text: string | undefined): number | null {
	const value = Number.parseFloat(text ?? '')

	return Number.isFinite(value) ? value : null
}

export function formatBitrate(bps: number): string {
	return bps >= 1_000_000
		? `${(bps / 1_000_000).toFixed(2)} Mbps`
		: `${Math.round(bps / 1000)} kbps`
}

function formatSampleRate(hzText: string | undefined): string | undefined {
	const hz = parseFloatSafe(hzText)

	if (hz === null || hz <= 0) return undefined

	const khz = hz / 1000

	return `${Number.isInteger(khz) ? khz : khz.toFixed(1)} kHz`
}

const MIME_NAMES = new Map([
	['audio/flac', 'FLAC'],
	['audio/mp4a-latm', 'AAC'],
	['audio/eac3-joc', 'E-AC-3 JOC'],
	['audio/eac3', 'E-AC-3'],
	['audio/ac3', 'AC-3'],
	['audio/mpeg', 'MP3'],
	['audio/opus', 'Opus'],
	['audio/vorbis', 'Vorbis'],
	['audio/raw', 'PCM'],
	['audio/alac', 'ALAC'],
])

const LOSSLESS_CODECS = new Set(['FLAC', 'ALAC', 'PCM'])

export function codecFromMime(mime: string | undefined): string | null {
	if (!mime) return null

	return MIME_NAMES.get(mime.toLowerCase()) ?? mime.replace(/^audio\//, '')
}

function stateKind(
	rawState: string | undefined,
	isPlaying: boolean,
): PlaybackStateKind {
	if (rawState === 'BUFFERING') return 'buffering'

	if (rawState === 'ENDED') return 'ended'

	if (rawState === 'READY') return isPlaying ? 'playing' : 'paused'

	return 'idle'
}

/** "系统解码器（c2.android.aac.decoder），输出 2 声道 PCM" → 主文案和细节 */
interface DecodePathParts {
	main: string
	detail?: string
}

function splitDecodePath(path: string | undefined): DecodePathParts {
	if (!path) return { main: '尚未开始解码' }

	// 括号里可能也有逗号，例如 "直通（不解码，交给系统或外接设备）"
	const match = path.match(/^([^（，]*)（([^）]*)）/)

	if (match) return { main: match[1], detail: match[2] }

	return { main: path.split('，')[0] }
}

function guessDecodePath(decoderName: string | undefined): string | undefined {
	if (!decoderName) return undefined

	return decoderName.toLowerCase().includes('ffmpeg')
		? 'FFmpeg 软解'
		: '系统解码器'
}

interface EqualizerStatus {
	enabled: boolean
	/** 前级和各频段都是 0 dB，开着也不改变声音 */
	flat: boolean
	preampDb: number
	preampText: string
}

/**
 * 解析原生 AudioDebugTracker.equalizerSummary() 的输出：
 * 「已关闭」或「已开启，前级 -2.0 dB，限幅器开，频段 +3.0 +1.0 …」
 */
function parseEqualizer(text: string | undefined): EqualizerStatus | null {
	if (!text) return null

	if (text === '已关闭') {
		return { enabled: false, flat: true, preampDb: 0, preampText: '' }
	}

	const preampText = text.match(/前级 ([+-]?[\d.]+ dB)/)?.[1] ?? ''
	const preampDb = parseFloatSafe(preampText) ?? 0

	const gains = (text.match(/频段 (.+)$/)?.[1] ?? '')
		.split(' ')
		.map((gain) => parseFloatSafe(gain))

	const flat = preampDb === 0 && gains.every((gain) => !gain)

	return { enabled: true, flat, preampDb, preampText }
}

function formatGain(gain: string): string {
	return gain.replace('-', '−')
}

function deviceIcon(type: string): string {
	if (type.includes('蓝牙')) return 'bluetooth'

	if (type.includes('USB')) return 'usb'

	if (type.includes('扬声器')) return 'cellphone-sound'

	return 'headphones'
}

/** "USB 音频（FiiO KA3）、扬声器（Pixel）" → 第一个设备的类型和型号 */
interface OutputDeviceInfo {
	type?: string
	product?: string
	note?: string
}

function parseOutputDevice(text: string | undefined): OutputDeviceInfo {
	if (!text) return {}

	if (!text.includes('（')) return { note: text }

	const [first] = text.split('、')
	const match = first.match(/^(.*?)（(.*)）$/)

	return match ? { type: match[1], product: match[2] } : { type: first }
}

/** 提示 id → 用户关掉它时的次数 */
export type DismissedAlerts = ReadonlyMap<string, number>

export function isAlertDismissed(
	alert: StatusAlert,
	dismissed: DismissedAlerts,
): boolean {
	const dismissedAt = dismissed.get(alert.id)

	return dismissedAt !== undefined && alert.count <= dismissedAt
}

/**
 * 去掉已经不成立的关闭记录：提示消失（比如播放器重建后计数清零、网速恢复）后，
 * 下次再出现时应该重新提示
 */
export function pruneDismissedAlerts(
	dismissed: DismissedAlerts,
	alerts: StatusAlert[],
): Map<string, number> {
	const next = new Map<string, number>()

	for (const alert of alerts) {
		const dismissedAt = dismissed.get(alert.id)

		if (dismissedAt !== undefined && alert.count >= dismissedAt) {
			next.set(alert.id, dismissedAt)
		}
	}

	return next
}

export function buildPlaybackStatus(
	sections: AudioDebugSection[],
	dismissed: DismissedAlerts = new Map(),
): PlaybackStatus | null {
	if (sections.length === 0) return null

	const get = createLookup(sections)

	const state = stateKind(
		get('播放状态', '状态'),
		get('播放状态', '正在播放') === '是',
	)

	const [positionText, durationText] = (
		get('播放状态', '播放位置') ?? ''
	).split(' / ')

	const bufferedAheadSec = parseFloatSafe(
		get('播放状态', '已缓冲（领先播放位置）'),
	)

	// 解码器输入的格式
	const mime = get('音频格式（解码器输入）', 'MIME')
	const codec = codecFromMime(mime)
	const sampleRate = formatSampleRate(get('音频格式（解码器输入）', '采样率'))
	const channels = parseIntSafe(get('音频格式（解码器输入）', '声道数'))
	const bitrateBps = parseBitrate(get('音频格式（解码器输入）', '码率'))

	const spec = [
		codec ?? undefined,
		sampleRate,
		channels > 0 ? `${channels} 声道` : undefined,
		bitrateBps === null ? undefined : formatBitrate(bitrateBps),
	].filter((part): part is string => part !== undefined)

	// 运行状况
	const bandwidthBps = parseBitrate(get('网络', '带宽估计'))

	const underruns = parseIntSafe(
		get('音频输出（AudioTrack）', '欠载（underrun）次数'),
	)

	const sinkErrors = parseIntSafe(
		get('音频输出（AudioTrack）', 'AudioSink 错误'),
	)

	const codecErrors = parseIntSafe(get('解码器', '解码器错误'))
	const errors = sinkErrors + codecErrors
	const isFullyCached = get('播放状态', '已完整缓存') === '是'
	const isPassthrough = get('音频输出（AudioTrack）', '输出模式') === '直通'

	const bufferedAheadMs =
		bufferedAheadSec === null ? null : Math.round(bufferedAheadSec * 1000)

	const host = get('播放状态', '来源主机')
	const isLocalFile = host === 'file' || host === 'content'

	// 本地文件不走网络，带宽估计是上一次联网留下的旧值，不能拿来比
	const networkTooSlow =
		!isLocalFile &&
		!isFullyCached &&
		bandwidthBps !== null &&
		bitrateBps !== null &&
		bandwidthBps < bitrateBps &&
		(state === 'buffering' ||
			(bufferedAheadMs !== null && bufferedAheadMs < LOW_BUFFER_MS))

	// 来源
	const downloaded = get('网络', '已完成加载 / 累计下载')?.split(' / ')[1]
	const activeLoads = get('网络', '进行中的加载')
	const sourceSub: string[] = []

	if (isLocalFile) sourceSub.push('本地文件')
	else sourceSub.push(isFullyCached ? '已完整缓存' : '边下边播')

	if (!isLocalFile && downloaded && !downloaded.startsWith('0 ')) {
		sourceSub.push(`已下 ${downloaded}`)
	}

	if (networkTooSlow && bandwidthBps !== null) {
		sourceSub.push(`带宽 ${formatBitrate(bandwidthBps)}`)
	} else if (activeLoads && activeLoads !== '无') {
		sourceSub.push(`加载中 ${activeLoads.split('（')[0]}`)
	}

	const source: ChainNode = {
		key: 'source',
		name: '来源',
		icon: isLocalFile ? 'folder-music-outline' : 'cloud-download-outline',
		main: isLocalFile ? '本地文件' : (host ?? '未知'),
		sub: isLocalFile ? [] : sourceSub,
		tone: networkTooSlow ? 'warn' : 'ok',
	}

	// 解码
	const decoderName = get('解码器', '解码器')

	// 旧版原生没有「解码路径」这一项，只能按解码器名字猜
	const decodePath = splitDecodePath(
		get('解码器', '解码路径') ?? guessDecodePath(decoderName),
	)

	const initDuration = get('解码器', '初始化耗时')?.split('（')[0]
	const dolbyOutcome = get('解码器', '杜比全景声')

	const dolbyLost =
		dolbyOutcome !== undefined &&
		(dolbyOutcome.startsWith('未保留') || dolbyOutcome.includes('可能被丢弃'))

	const decodeSub: string[] = []

	if (decoderName && !decodePath.detail?.includes(decoderName)) {
		decodeSub.push(decoderName)
	} else if (decodePath.detail) {
		decodeSub.push(decodePath.detail)
	}

	if (initDuration) decodeSub.push(`初始化 ${initDuration}`)

	if (codecErrors > 0) decodeSub.push(`解码错误 ${codecErrors} 次`)

	if (dolbyOutcome && dolbyOutcome !== '不是杜比音轨') {
		decodeSub.push(`全景声${dolbyOutcome.startsWith('已保留') ? '已保留' : ''}`)
	}

	const decode: ChainNode = {
		key: 'decode',
		name: '解码',
		icon: 'chip',
		main: decodePath.main,
		sub: decodeSub,
		tone: codecErrors > 0 ? 'err' : dolbyLost ? 'warn' : 'ok',
	}

	// 处理
	const gainText = get('播放状态', '响度均衡增益')

	const gainDb =
		gainText && gainText !== '已关闭' ? parseFloatSafe(gainText) : null

	const [speedText, pitchText] = (get('播放状态', '倍速 / 音调') ?? '').split(
		' / ',
	)

	const speed = parseFloatSafe(speedText)
	const pitch = parseFloatSafe(pitchText)
	const effects: string[] = []

	if (gainDb !== null && gainDb !== 0 && gainText) {
		effects.push(`响度均衡 ${formatGain(gainText)}`)
	}

	const equalizer = parseEqualizer(get('播放状态', '均衡器'))

	if (equalizer?.enabled && !equalizer.flat) effects.push('均衡器')

	if (speed !== null && speed !== 1) effects.push(`倍速 ${speed}×`)

	if (pitch !== null && pitch !== 1) effects.push(`音调 ${pitch}`)

	const dspItems: ChainItem[] = []

	if (gainText) {
		const value =
			gainText === '已关闭' || gainText === DOLBY_LOUDNESS_SKIPPED
				? gainText
				: formatGain(gainText)

		dspItems.push({
			key: 'loudness',
			label: '响度均衡',
			value,
			active: gainDb !== null && gainDb !== 0,
		})
	}

	if (equalizer) {
		let value = '已关闭'

		if (equalizer.enabled && equalizer.flat) value = '已开启（平直）'
		else if (equalizer.enabled) {
			value = equalizer.preampDb
				? `已开启 · 前级 ${formatGain(equalizer.preampText)}`
				: '已开启'
		}

		dspItems.push({
			key: 'equalizer',
			label: '均衡器',
			value,
			active: equalizer.enabled && !equalizer.flat,
		})
	}

	if (speed !== null) {
		const speedValue = speed === 1 ? '1.0×' : `${speed}×`

		dspItems.push({
			key: 'speed',
			label: '倍速',
			value:
				pitch !== null && pitch !== 1
					? `${speedValue} · 音调 ${pitch}`
					: speedValue,
			active: speed !== 1 || (pitch !== null && pitch !== 1),
		})
	}

	const dsp: ChainNode = isPassthrough
		? {
				key: 'dsp',
				name: '处理',
				icon: 'tune-variant',
				main: '已跳过',
				sub: ['直通输出时不做任何处理'],
				tone: 'ok',
			}
		: {
				key: 'dsp',
				name: '处理',
				icon: 'tune-variant',
				main: effects.length > 0 ? effects.join('，') : '未处理',
				sub: [],
				items: dspItems,
				tone: effects.length > 0 ? 'dsp' : 'ok',
			}

	// 输出
	const encoding = get('音频输出（AudioTrack）', '编码')
	const outputRate = formatSampleRate(get('音频输出（AudioTrack）', '采样率'))
	const trackBuffer = get('音频输出（AudioTrack）', '缓冲大小')
	const trackBufferMs = trackBuffer?.match(/约 (\d+ms)/)?.[1]
	const tunneling = get('音频输出（AudioTrack）', '隧道模式')
	const outputSub: string[] = []

	if (trackBufferMs) outputSub.push(`缓冲约 ${trackBufferMs}`)
	else if (trackBuffer) outputSub.push(`缓冲 ${trackBuffer}`)

	if (tunneling) outputSub.push(tunneling === '是' ? '隧道模式' : '非隧道')

	if (underruns > 0) outputSub.push(`欠载 ${underruns} 次`)

	if (sinkErrors > 0) outputSub.push(`输出错误 ${sinkErrors} 次`)

	const output: ChainNode = {
		key: 'output',
		name: '输出',
		icon: 'sine-wave',
		main: encoding
			? [isPassthrough ? `直通 ${encoding}` : encoding, outputRate]
					.filter(Boolean)
					.join(' · ')
			: '尚未创建输出',
		sub: outputSub,
		tone: sinkErrors > 0 || underruns > 0 ? 'err' : 'ok',
	}

	// 设备
	const outputDevice = parseOutputDevice(get('其他', '输出设备'))
	const isBluetooth = outputDevice.type?.includes('蓝牙') ?? false
	const lossless = codec !== null && LOSSLESS_CODECS.has(codec)
	const deviceSub: string[] = []

	if (outputDevice.product) deviceSub.push(outputDevice.product)

	if (outputDevice.note) deviceSub.push(outputDevice.note)

	if (isBluetooth && lossless) deviceSub.push('蓝牙会再做一次有损编码')

	const device: ChainNode = {
		key: 'device',
		name: '设备',
		icon: deviceIcon(outputDevice.type ?? ''),
		main: outputDevice.type ?? '未知',
		sub: deviceSub,
		tone: isBluetooth && lossless ? 'warn' : 'ok',
	}

	// 提示
	const alerts: StatusAlert[] = []

	if (underruns > 0) {
		alerts.push({
			id: 'underrun',
			count: underruns,
			tone: 'err',
			title: `音频欠载 ${underruns} 次`,
			text: get('音频输出（AudioTrack）', '最近一次欠载')?.replace(
				/^(.*?前)，/,
				'最近一次 $1：',
			),
		})
	}

	if (errors > 0) {
		alerts.push({
			id: 'error',
			count: errors,
			tone: 'err',
			title: `播放出错 ${errors} 次`,
			text: get('音频输出（AudioTrack）', '最近一次音频错误'),
		})
	}

	if (networkTooSlow && bandwidthBps !== null && bitrateBps !== null) {
		alerts.push({
			id: 'slow-network',
			count: 1,
			tone: 'warn',
			title: '网速跟不上码率',
			text: `带宽估计 ${formatBitrate(bandwidthBps)}，低于音频码率 ${formatBitrate(bitrateBps)}`,
		})
	}

	if (dolbyLost && dolbyOutcome) {
		alerts.push({
			id: 'dolby-lost',
			count: 1,
			tone: 'warn',
			title: '全景声没有保留',
			text: dolbyOutcome,
		})
	}

	return {
		state,
		positionMs: parseClock(positionText),
		durationMs: parseClock(durationText),
		bufferedAheadMs,
		spec,
		codec,
		bitrateBps,
		bandwidthBps,
		underruns,
		errors,
		isFullyCached,
		isPassthrough,
		chain: [source, decode, dsp, output, device],
		alerts,
		verdict: buildVerdict({
			lossless,
			isPassthrough,
			effects,
			alerts: alerts.filter((alert) => !isAlertDismissed(alert, dismissed)),
			isBluetooth,
			hasDecoder: decoderName !== undefined || isPassthrough,
		}),
	}
}

function buildVerdict(params: {
	lossless: boolean
	isPassthrough: boolean
	effects: string[]
	alerts: StatusAlert[]
	isBluetooth: boolean
	hasDecoder: boolean
}): StatusVerdict {
	const { lossless, isPassthrough, effects, alerts, isBluetooth, hasDecoder } =
		params

	if (alerts.some((alert) => alert.tone === 'err')) {
		return { tone: 'err', text: '播放过程中出了问题，见上方提示' }
	}

	if (!hasDecoder) return { tone: 'ok', text: '等待解码开始' }

	if (isPassthrough) {
		return { tone: 'ok', text: '原样直通给系统或外接设备，不经过任何处理' }
	}

	const head = lossless ? '无损解码' : '有损音源'

	if (isBluetooth && lossless) {
		return { tone: 'warn', text: `${head}，但蓝牙链路会再次有损编码` }
	}

	if (effects.length > 0) {
		return { tone: 'dsp', text: `${head}，${effects.join('、')}` }
	}

	return { tone: 'ok', text: `${head}，未经处理原样输出` }
}
