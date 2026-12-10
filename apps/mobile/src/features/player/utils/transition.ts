import type { TransitionMode, TransitionPlan } from '@bbplayer/orpheus'

export const TRANSITION_MODE_LABELS: Record<TransitionMode, string> = {
	beat_mix: '对拍混音',
	crossfade: '交叉淡化',
	fade_then_cut: '淡出后切换',
	hard_cut: '直接切换',
	fade_in: '淡入',
	echo_out: '回声收尾',
}

/** 没有做成对拍混音的原因 */
const BEAT_SKIP_LABELS = new Map<string, string>([
	['user', '已改用普通淡化'],
	['no_beats', '没分析出节拍'],
	['low_confidence', '节拍不够清楚'],
	['no_drums', '没找到鼓点'],
	['tempo_diff', '两首速度差太大'],
	['mode', '这种过渡方式不对拍'],
	['key_clash', '两首调性不搭'],
	['drift', '交接太长会错拍'],
	['dense', '两段都太满，叠起来会糊'],
	['late', '来不及准备'],
	['queue_changed', '下一首变了'],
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

/** 过渡结束的时间（上一首的媒体时间） */
export function transitionEndMs(plan: TransitionPlan) {
	return plan.cutMs + plan.outHoldMs + plan.outFadeMs
}

/**
 * 卡片标题下面那一行：这次到底怎么混的。
 * 图表里不再放说明胶囊，这段文字就是全部解释。
 */
export function transitionDetail(
	plan: TransitionPlan,
	tailPeriodMs?: number | null,
) {
	if (plan.mode === 'echo_out' && plan.echoDelayMs) {
		const back = plan.echoBackMs
			? ` · 退 ${(plan.echoBackMs / 1000).toFixed(1)}s 避开人声`
			: ''

		return `回声 ${(plan.echoDelayMs / 1000).toFixed(2)}s${back}`
	}

	if (plan.mixBeats && plan.mixBeats > 0) {
		const swap =
			plan.bassSwapMs !== null && tailPeriodMs && tailPeriodMs > 0
				? ` · 第 ${Math.max(
						1,
						Math.round(plan.bassSwapMs / tailPeriodMs) + 1,
					)} 拍换低音`
				: ''

		return `${plan.mixBeats} 拍交接${swap} · LR4 三段`
	}

	const overlap = Math.max(
		0,
		plan.outHoldMs + plan.outFadeMs - Math.max(0, plan.inOffsetMs),
	)

	return overlap > 0 ? `重叠 ${(overlap / 1000).toFixed(1)}s` : '首尾相接'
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
