import type {
	TransitionBeats,
	TransitionLane,
	TransitionMode,
	TransitionPlan,
} from '@bbplayer/orpheus'

export const TRANSITION_MODE_LABELS: Record<TransitionMode, string> = {
	beat_mix: '对拍混音',
	crossfade: '交叉淡化',
	fade_then_cut: '淡出后切换',
	hard_cut: '直接切换',
	fade_in: '淡入',
	echo_out: '回声收尾',
}

const EFFECTS: Record<TransitionLane['target'], string> = {
	gain: '增益调整',
	low: '低频调整',
	mid: '中频避让',
	high: '高频调整',
	high_pass_hz: '高通',
	low_pass_hz: '低通',
	delay_send: '延迟',
	reverb_send: '混响',
}

export function transitionLabel(plan: TransitionPlan) {
	if (plan.program && plan.mode === 'echo_out') return '延迟混音'

	return TRANSITION_MODE_LABELS[plan.mode] ?? plan.mode
}

export function effectLabels(plan: TransitionPlan) {
	return [
		...new Set(
			plan.program?.lanes.map((lane) => EFFECTS[lane.target] ?? lane.target),
		),
	]
}

export function programStats(plan: TransitionPlan) {
	const program = plan.program

	if (!program) return []

	const rows = program.lanes.map(({ side, target, points }) => {
		const hz = target === 'high_pass_hz' || target === 'low_pass_hz'

		const values = points.map(({ value }) =>
			hz
				? value === 0
					? '旁通'
					: Math.round(value) + 'Hz'
				: Math.round(value * 100) + '%',
		)

		return {
			label: (side === 'out' ? '出曲' : '入曲') + (EFFECTS[target] ?? target),
			value: values.join(' → '),
		}
	})

	if (!rows.length) rows.push({ label: '附加效果', value: '无' })

	if (program.delayMs != null)
		rows.push({ label: '延迟间隔', value: Math.round(program.delayMs) + ' ms' })

	if (program.tailMs > 0)
		rows.push({ label: '效果尾音', value: Math.round(program.tailMs) + ' ms' })

	return rows
}

/** 没有做成对拍混音的原因 */
const BEAT_SKIP_LABELS = new Map<string, string>([
	['user', '已改用普通淡化'],
	['no_beats', '没分析出节拍'],
	['low_confidence', '节拍不够清楚'],
	['tempo_diff', '两首速度差太大'],
	['mode', '这种过渡方式不对拍'],
	['mix_meter_clash', '两首拍号不同'],
	['mix_key_clash', '两首调性不搭'],
	['mix_drift', '交接太长会错拍'],
	['mix_outside_valid', '交接那段拍子认不准'],
	['mix_too_early', '交接点太靠前'],
	['mix_short_in_fade', '下一首进来太急'],
])

/** 整个过渡没做的原因 */
const SKIP_REASON_LABELS = new Map<string, string>([
	['user', '已关闭这次过渡'],
	['late', '来不及准备'],
	['last_track', '已是最后一首'],
	['repeat_one', '单曲循环'],
	['speed', '正在变速播放'],
	['too_short', '歌曲太短'],
	['sleep_timer', '定时关闭'],
])

/** 想回声收尾却没做的原因 */
const ECHO_SKIP_LABELS = new Map<string, string>([
	['vocal', '附近都有人声'],
	['no_vocal_data', '没有人声数据'],
	['long_fade', '上一首本来就是长淡出'],
	['fade_in', '下一首是淡入'],
	['no_end', '不知道这首在哪结束'],
	['outside_valid', '结尾的拍子认不出来'],
	['too_early', '回声点在开头之前'],
])

export function skipReasonLabel(reason: string | null | undefined) {
	if (!reason) return '不过渡'

	return SKIP_REASON_LABELS.get(reason) ?? reason
}

export function beatSkipLabel(reason: string | null | undefined) {
	if (!reason) return null

	return BEAT_SKIP_LABELS.get(reason) ?? reason
}

export function echoSkipLabel(reason: string | null | undefined) {
	if (!reason) return null

	return ECHO_SKIP_LABELS.get(reason) ?? reason
}

/** 被当成两倍速、按一半速度对拍的一侧 */
export function halvedLabel(halved: string | null | undefined) {
	if (!halved) return null

	if (halved === 'both') return '两首'

	return halved === 'tail' ? '上一首' : '下一首'
}

/** 冲刷收完后上一首再用多久关掉（原生 WASH_CLOSE_FRAMES） */
const WASH_CLOSE_MS = 30

/**
 * 上一首在切点之后的媒体时长换成实际听到的时长。
 * 只有对拍混音会让上一首变速：倍率从 1 线性变到 auxSpeed，用 auxRampMs。
 */
export function outgoingWallMs(plan: TransitionPlan, mediaMs: number) {
	const s = plan.mode === 'beat_mix' ? (plan.auxSpeed ?? 1) : 1

	if (Math.abs(s - 1) < 1e-6 || mediaMs <= 0) return mediaMs

	const r = Math.max(0, plan.auxRampMs ?? 0)
	const rampMedia = (r * (1 + s)) / 2

	if (r <= 0 || mediaMs >= rampMedia) {
		return r + (mediaMs - rampMedia) / s
	}

	// m = t + (s - 1) t² / (2r)，解出 t
	const a = (s - 1) / (2 * r)

	return (-1 + Math.sqrt(Math.max(0, 1 + 4 * a * mediaMs))) / (2 * a)
}

/** 实际时长换回上一首的媒体时长，outgoingWallMs 的反函数 */
export function outgoingMediaMs(plan: TransitionPlan, wallMs: number) {
	const s = plan.mode === 'beat_mix' ? (plan.auxSpeed ?? 1) : 1

	if (Math.abs(s - 1) < 1e-6 || wallMs <= 0) return wallMs

	const r = Math.max(0, plan.auxRampMs ?? 0)

	if (r <= 0 || wallMs >= r) {
		return (r * (1 + s)) / 2 + (wallMs - r) * s
	}

	return wallMs + ((s - 1) * wallMs * wallMs) / (2 * r)
}

/** 过渡里各个时间点，都是切点之后实际经过的时长（毫秒） */
export interface TransitionTimes {
	/** 上一首开始淡出 */
	holdEnd: number
	/** 上一首完全消失 */
	outEnd: number
	/** 下一首开始进来 */
	inOffset: number
	/** 下一首淡入完 */
	inEnd: number
	/** 换低音，没有为 null */
	bassSwap: number | null
	/** 冲刷开始、结束，没有冲刷为 null */
	washStart: number | null
	washEnd: number | null
}

export function transitionTimes(plan: TransitionPlan): TransitionTimes {
	const holdEnd = outgoingWallMs(plan, plan.outHoldMs)
	const inOffset = outgoingWallMs(plan, plan.inOffsetMs)

	const bassSwap =
		plan.bassSwapMs === null ? null : outgoingWallMs(plan, plan.bassSwapMs)

	let outEnd = holdEnd + plan.outFadeMs
	let washStart: number | null = null
	let washEnd: number | null = null

	if (plan.wash) {
		washStart = Math.max(0, inOffset - (plan.washBeforeMs ?? 0))
		washEnd = inOffset + (plan.washAfterMs ?? 0)
		outEnd = Math.min(outEnd, washEnd + WASH_CLOSE_MS)
	}

	return {
		holdEnd,
		outEnd,
		inOffset,
		inEnd: inOffset + plan.inFadeMs,
		bassSwap,
		washStart,
		washEnd,
	}
}

/** 两首同时在响的时长（实际时长） */
export function transitionOverlapMs(plan: TransitionPlan) {
	const t = transitionTimes(plan)

	return Math.max(0, t.outEnd - Math.max(0, t.inOffset))
}

/** 换低音落在交接的第几拍（从下一首进来那拍数起，第 1 拍） */
export function bassSwapBeat(
	plan: TransitionPlan,
	tailBeats?: TransitionBeats | null,
) {
	if (plan.bassSwapMs === null) return null
	const period = tailBeats?.periodMs

	if (period && period > 0) {
		return Math.max(
			1,
			Math.round((plan.bassSwapMs - plan.inOffsetMs) / period) + 1,
		)
	}

	if (plan.mixBeats) return Math.floor(plan.mixBeats / 2) + 1

	return null
}

/** 节拍网格的 BPM（原生算好的，旧数据用拍长推） */
export function beatsBpm(beats?: TransitionBeats | null) {
	if (!beats) return null

	if (beats.bpm > 0) return beats.bpm

	if (beats.periodMs > 0) return 60000 / beats.periodMs

	return null
}

/**
 * 卡片标题下面那一行：这次到底怎么混的。
 * 图表里不再放说明胶囊，这段文字就是全部解释。
 */
export function transitionDetail(
	plan: TransitionPlan,
	tailBeats?: TransitionBeats | null,
) {
	if (plan.mode === 'echo_out' && plan.echoDelayMs) {
		const back = plan.echoBackMs
			? ` · 退 ${(plan.echoBackMs / 1000).toFixed(1)}s 避开人声`
			: ''

		return `回声 ${(plan.echoDelayMs / 1000).toFixed(2)}s${back}`
	}

	if (plan.mixBeats && plan.mixBeats > 0) {
		const beat = bassSwapBeat(plan, tailBeats)
		const swap = beat === null ? '' : ` · 第 ${beat} 拍换低音`

		return `${plan.mixBeats} 拍交接${swap}`
	}

	const overlap = transitionOverlapMs(plan)

	const base = overlap > 0 ? `重叠 ${(overlap / 1000).toFixed(1)}s` : '首尾相接'

	return plan.wash ? `${base} · 滤波冲刷` : base
}

export function formatCountdown(ms: number) {
	const seconds = Math.max(0, Math.ceil(ms / 1000))
	const m = Math.floor(seconds / 60)
	const s = seconds % 60

	return `${m}:${s.toString().padStart(2, '0')}`
}

/** 调试用的媒体时间：3:52.4 */
export function formatMediaTime(ms: number) {
	const seconds = Math.max(0, ms) / 1000
	const m = Math.floor(seconds / 60)
	const s = (seconds % 60).toFixed(1).padStart(4, '0')

	return `${m}:${s}`
}
