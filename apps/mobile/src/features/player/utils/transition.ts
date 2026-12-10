import type {
	TransitionInfo,
	TransitionMode,
	TransitionPlan,
} from '@bbplayer/orpheus'

export const TRANSITION_MODE_LABELS: Record<TransitionMode, string> = {
	beat_mix: '对拍混音',
	crossfade: '交叉淡化',
	fade_then_cut: '淡出后切换',
	hard_cut: '直接切换',
	fade_in: '淡入',
}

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

/** 没做成对拍混音的原因 */
const BEAT_SKIP_LABELS = new Map<string, string>([
	['no_beats', '节拍还没分析出来'],
	['low_confidence', '节拍不够稳定'],
	['no_drums', '鼓点不明显'],
	['tempo_diff', '两首速度差太多'],
	['mode', '下一首开头不适合'],
	['mix_drift', '拍子对不齐'],
	['mix_dense', '交接处太满'],
	['user', '已改用普通淡化'],
])

export function skipReasonLabel(reason: string | null | undefined) {
	if (!reason) return '不过渡'

	return SKIP_REASON_LABELS.get(reason) ?? reason
}

export function beatSkipLabel(plan: TransitionPlan) {
	if (!plan.beatSkip) return null
	const label = BEAT_SKIP_LABELS.get(plan.beatSkip) ?? plan.beatSkip

	if (plan.beatSkip === 'tempo_diff' && plan.tempoDiffPct !== null) {
		return `${label}（${plan.tempoDiffPct.toFixed(1)}%）`
	}

	return label
}

/** 过渡结束的时间（上一首的媒体时间） */
export function transitionEndMs(plan: TransitionPlan) {
	return plan.cutMs + plan.outHoldMs + plan.outFadeMs
}

/** 当前这首结尾的过渡是否该在界面上显示 */
export function isTransitionVisible(
	info: TransitionInfo,
	currentTrackId: string | undefined,
) {
	if (info.phase === 'idle' || !info.plan) return false

	// 过渡进行中和刚结束时主播放器可能已经换到下一首
	if (info.phase === 'mixing' || info.phase === 'done') return true

	return info.fromId === currentTrackId
}

export function formatCountdown(ms: number) {
	const seconds = Math.max(0, Math.ceil(ms / 1000))
	const m = Math.floor(seconds / 60)
	const s = seconds % 60

	return `${m}:${s.toString().padStart(2, '0')}`
}
