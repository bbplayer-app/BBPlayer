import type {
	Track as OrpheusTrack,
	TransitionInfo,
	TransitionPlan,
} from '@bbplayer/orpheus'
import { useProgress } from '@bbplayer/orpheus'
import { Image } from 'expo-image'
import { ScrollView, StyleSheet, View } from 'react-native'
import { Icon, Text } from 'react-native-paper'

import {
	ENVELOPE_CHART_HEIGHT,
	mixWaveHeight,
	type MixDensity,
	TransitionEnvelopeChart,
	TransitionMixWave,
} from '@/features/player/components/main/TransitionCharts'
import type { TransitionDeckColors } from '@/features/player/components/main/transitionDeckTheme'
import {
	bassSwapBeat,
	beatSkipLabel,
	beatsBpm,
	echoSkipLabel,
	formatCountdown,
	formatMediaTime,
	halvedLabel,
	outgoingWallMs,
	transitionOverlapMs,
	TRANSITION_MODE_LABELS,
	transitionTimes,
} from '@/features/player/utils/transition'
import useCurrentTrackId from '@/hooks/player/useCurrentTrackId'
import { usePlayerQueue } from '@/hooks/queries/orpheus'

const EMPTY_QUEUE: OrpheusTrack[] = []

/** 产品态里图表之外那些固定块的高度：一行曲目、控制条和间距 */
const PRODUCT_FIXED_HEIGHT = 96

/** 非对拍过渡多一行“没有对拍 · 原因” */
const PRODUCT_NOTE_HEIGHT = 26

function productFixedHeight(plan: TransitionPlan) {
	const note =
		plan.mode !== 'beat_mix' && beatSkipLabel(plan.beatSkip)
			? PRODUCT_NOTE_HEIGHT
			: 0

	return PRODUCT_FIXED_HEIGHT + note
}

/** 卡片矮的时候换更简洁的一档图表，保证整块内容都放得下 */
function pickMixDensity(plan: TransitionPlan, space: number): MixDensity {
	for (const density of ['full', 'compact', 'minimal'] as const) {
		if (mixWaveHeight(plan, density) <= space) return density
	}

	return 'minimal'
}

/**
 * 产品态内容区该多高：挑一档放得下的图表，加上固定块的高度。
 * 卡片高度由这个数决定，而不是反过来测内容，所以不会有留白或裁掉。
 */
export function productBodyHeight(plan: TransitionPlan, available: number) {
	const fixed = productFixedHeight(plan)
	const space = available - fixed
	const density = pickMixDensity(plan, space)

	return Math.min(available, mixWaveHeight(plan, density) + fixed)
}

function roundedBpm(beats: TransitionInfo['tailBeats']) {
	const bpm = beatsBpm(beats)

	return bpm === null ? null : Math.round(bpm)
}

function fmtSec(ms: number, digits = 1) {
	return `${(ms / 1000).toFixed(digits)}s`
}

/** 低音交接带那一栏的说明 */
function bandsLabel(plan: TransitionPlan) {
	if (plan.bassSwapMs !== null) return '两首三段 · 换低音'

	if (plan.wash) return '上一首三段 · 冲刷'

	return '上一首中频先收'
}

/** 曲目时长：3:35 */
function formatTrackDuration(seconds: number | undefined) {
	if (!seconds || seconds <= 0) return null
	const total = Math.round(seconds)

	return `${Math.floor(total / 60)}:${(total % 60).toString().padStart(2, '0')}`
}

/**
 * 把当前播放位置换算到过渡图上。
 *
 * 切歌前读的是上一首的媒体时间，切歌后主播放器已经换到下一首；两边要分别走
 * 各自的时间映射，否则指针会跑到图外消失。
 */
function chartPlayheadMs(
	info: TransitionInfo,
	plan: TransitionPlan,
	positionMs: number,
	currentTrackId: string | undefined,
) {
	if (currentTrackId && info.toId && currentTrackId === info.toId) {
		return transitionTimes(plan).inOffset + (positionMs - plan.inStartMs)
	}

	if (currentTrackId && info.fromId && currentTrackId !== info.fromId) {
		return null
	}

	const offset = positionMs - plan.cutMs

	return offset <= 0 ? offset : outgoingWallMs(plan, offset)
}

function planStats(info: TransitionInfo, plan: TransitionPlan) {
	const tailBpm = roundedBpm(info.tailBeats)
	const headBpm = roundedBpm(info.headBeats)
	const times = transitionTimes(plan)
	const swapBeat = bassSwapBeat(plan, info.tailBeats)

	const rows: { label: string; value: string }[] = [
		{ label: '模式', value: TRANSITION_MODE_LABELS[plan.mode] },
		{ label: '切点', value: formatMediaTime(plan.cutMs) },
		{
			label: '淡出',
			value: `${fmtSec(times.holdEnd)} 后 · ${fmtSec(plan.outFadeMs)}`,
		},
		{
			label: '进入',
			value: `${fmtSec(times.inOffset)} 后 · ${fmtSec(plan.inFadeMs)}`,
		},
		{
			label: '重叠',
			value: fmtSec(transitionOverlapMs(plan)),
		},
		{
			label: '下一首起点',
			value: plan.inStartMs >= 1000 ? formatMediaTime(plan.inStartMs) : '开头',
		},
	]

	if (plan.mixBeats) {
		rows.push({ label: '交接拍数', value: `${plan.mixBeats} 拍` })
	}

	rows.push(
		{
			label: '换低音',
			value:
				times.bassSwap !== null
					? `${swapBeat !== null ? `第 ${swapBeat} 拍 · ` : ''}${fmtSec(times.bassSwap, 2)} 后`
					: '无',
		},
		{ label: '分频', value: bandsLabel(plan) },
	)

	if (plan.wash && times.washStart !== null && times.washEnd !== null) {
		rows.push({
			label: '冲刷',
			value: `${fmtSec(times.washStart)} → ${fmtSec(times.washEnd)}`,
		})
	}

	if (plan.mode === 'echo_out') {
		rows.push(
			{
				label: '回声间隔',
				value: plan.echoDelayMs !== null ? fmtSec(plan.echoDelayMs, 2) : '—',
			},
			{
				label: '回声点',
				value: plan.echoBackMs ? `退 ${fmtSec(plan.echoBackMs)}` : '小节末尾',
			},
		)
	}

	if (plan.echoVocal !== null) {
		rows.push({
			label: '回声点人声',
			value: `${Math.round(plan.echoVocal * 100)}%`,
		})
	}

	if (plan.vocalClash !== null) {
		rows.push({
			label: '人声重叠',
			value: `${Math.round(plan.vocalClash * 100)}%`,
		})
	}

	rows.push(
		{
			label: '半速',
			value: halvedLabel(plan.halved) ?? '无',
		},
		{
			label: '代价',
			value: plan.cost !== null ? plan.cost.toFixed(3) : '—',
		},
		{
			label: '上一首速度',
			value:
				plan.auxSpeed !== null && Math.abs(plan.auxSpeed - 1) > 0.0005
					? `x${plan.auxSpeed.toFixed(3)}${plan.auxRampMs ? ` · ${fmtSec(plan.auxRampMs)} 渐变` : ''}`
					: '不变',
		},
		{
			label: '拍速差',
			value:
				plan.tempoDiffPct !== null ? `${plan.tempoDiffPct.toFixed(2)}%` : '—',
		},
		{
			label: '节拍',
			value:
				tailBpm || headBpm
					? `${tailBpm ?? '—'} / ${headBpm ?? '—'} BPM`
					: '未分析',
		},
		{
			label: '拍号',
			value: `${info.tailBeats?.barBeats ?? '—'} / ${info.headBeats?.barBeats ?? '—'} 拍一小节`,
		},
		{
			label: '置信度',
			value: `${info.tailBeats ? info.tailBeats.confidence.toFixed(2) : '—'} / ${info.headBeats ? info.headBeats.confidence.toFixed(2) : '—'}`,
		},
		{
			label: '网格',
			value: `${plan.tailGrid ?? '—'} / ${plan.headGrid ?? '—'}`,
		},
		{ label: '来源', value: plan.source },
	)

	const beatSkip = beatSkipLabel(plan.beatSkip)

	if (beatSkip) {
		rows.push({ label: '跳过对拍', value: beatSkip })
	}

	const echoSkip = echoSkipLabel(plan.echoSkip)

	if (echoSkip) {
		rows.push({ label: '跳过回声', value: echoSkip })
	}

	if (info.userChoice) {
		rows.push({ label: '用户选择', value: info.userChoice })
	}

	return rows
}

function LegendDot({ color, label }: { color: string; label: string }) {
	return (
		<View style={styles.legendItem}>
			<View style={[styles.legendDot, { backgroundColor: color }]} />
			<Text
				variant='labelSmall'
				style={styles.legendLabel}
			>
				{label}
			</Text>
		</View>
	)
}

/** 只留下下一首这一行：当前这首在播放页上本来就看得到 */
function NextTrackRow({
	track,
	bpm,
	durationSeconds,
	deck,
}: {
	track: OrpheusTrack | undefined
	bpm: number | null
	/** 播放器实测时长（秒），切歌后面板里的“下一首”就是当前曲目 */
	durationSeconds?: number
	deck: TransitionDeckColors
}) {
	const duration = formatTrackDuration(
		durationSeconds && durationSeconds > 0 ? durationSeconds : track?.duration,
	)

	const meta = [bpm !== null ? `${bpm} BPM` : null, duration]
		.filter(Boolean)
		.join(' · ')

	return (
		<View style={styles.trackRow}>
			{track?.artwork ? (
				<Image
					source={track.artwork}
					style={[styles.cover, { backgroundColor: deck.lane }]}
					contentFit='cover'
					transition={120}
				/>
			) : (
				<View
					style={[
						styles.cover,
						styles.coverFallback,
						{ backgroundColor: deck.lane },
					]}
				>
					<Icon
						source='music-note'
						size={16}
						color={deck.muted}
					/>
				</View>
			)}
			<View style={styles.trackText}>
				<View style={styles.trackTitleLine}>
					<Text style={[styles.trackLabel, { color: deck.muted }]}>下一首</Text>
					<Text
						numberOfLines={1}
						style={[styles.trackTitle, { color: deck.text }]}
					>
						{track?.title ?? '未知曲目'}
					</Text>
				</View>
				<Text
					numberOfLines={1}
					style={[styles.trackArtist, { color: deck.muted }]}
				>
					{track?.artist ?? '未知作者'}
				</Text>
			</View>
			{meta.length > 0 && (
				<Text style={[styles.trackDuration, { color: deck.muted }]}>
					{meta}
				</Text>
			)}
		</View>
	)
}

function DeckControl({
	label,
	value,
	deck,
}: {
	label: string
	value: string
	deck: TransitionDeckColors
}) {
	return (
		<View style={styles.control}>
			<Text
				variant='labelSmall'
				style={[styles.controlLabel, { color: deck.muted }]}
			>
				{label}
			</Text>
			<Text
				numberOfLines={1}
				style={[styles.controlValue, { color: deck.text }]}
			>
				{value}
			</Text>
		</View>
	)
}

function ProductView({
	info,
	plan,
	playheadMs,
	width,
	height,
	toTrackDuration,
	deck,
}: {
	info: TransitionInfo
	plan: TransitionPlan
	playheadMs: number | null
	width: number
	/** 内容区高度，图表按剩下的空间挑档位 */
	height: number
	/** 实测时长（秒），没有时回退到队列元数据 */
	toTrackDuration?: number
	deck: TransitionDeckColors
}) {
	const { data: queue = EMPTY_QUEUE } = usePlayerQueue()
	const toTrack = queue.find((track) => track.id === info.toId)

	const overlap = transitionOverlapMs(plan)
	const swapBeat = bassSwapBeat(plan, info.tailBeats)

	const skip = plan.mode === 'beat_mix' ? null : beatSkipLabel(plan.beatSkip)
	const density = pickMixDensity(plan, height - productFixedHeight(plan))

	return (
		<View style={[styles.deck, { height }]}>
			<TransitionMixWave
				info={info}
				plan={plan}
				playheadMs={playheadMs}
				width={width}
				deck={deck}
				density={density}
			/>
			<View style={styles.deckFooter}>
				<NextTrackRow
					track={toTrack}
					bpm={roundedBpm(info.headBeats)}
					durationSeconds={toTrackDuration}
					deck={deck}
				/>
				{skip && (
					<Text
						numberOfLines={1}
						style={[styles.deckNote, { color: deck.muted }]}
					>
						没有对拍 · {skip}
					</Text>
				)}
				<View style={[styles.controls, { borderColor: deck.divider }]}>
					<DeckControl
						label='切点'
						value={formatCountdown(plan.cutMs)}
						deck={deck}
					/>
					<DeckControl
						label='重叠'
						value={overlap > 0 ? `${(overlap / 1000).toFixed(1)}s` : '—'}
						deck={deck}
					/>
					{plan.mode === 'echo_out' ? (
						<DeckControl
							label='回声'
							value={
								plan.echoDelayMs !== null
									? `${(plan.echoDelayMs / 1000).toFixed(2)}s`
									: '—'
							}
							deck={deck}
						/>
					) : (
						<DeckControl
							label={plan.wash ? '冲刷' : '换低音'}
							value={
								plan.wash
									? '先收低音'
									: swapBeat !== null
										? `第 ${swapBeat} 拍`
										: '不换'
							}
							deck={deck}
						/>
					)}
				</View>
			</View>
		</View>
	)
}

function DebugView({
	info,
	plan,
	playheadMs,
	width,
	deck,
}: {
	info: TransitionInfo
	plan: TransitionPlan
	playheadMs: number | null
	width: number
	deck: TransitionDeckColors
}) {
	const stats = planStats(info, plan)

	return (
		<>
			<View style={[styles.chart, { height: ENVELOPE_CHART_HEIGHT }]}>
				<TransitionEnvelopeChart
					info={info}
					plan={plan}
					playheadMs={playheadMs}
					width={width}
					deck={deck}
				/>
			</View>
			<View style={styles.legend}>
				<LegendDot
					color={deck.outgoing}
					label='当前'
				/>
				<LegendDot
					color={deck.incoming}
					label='下一首'
				/>
				<Text
					variant='labelSmall'
					numberOfLines={1}
					style={[styles.legendHint, { color: deck.muted }]}
				>
					浅色原始 · 实色实际听到 · 菱形换低音
				</Text>
			</View>
			<View style={styles.stats}>
				{stats.map((row) => (
					<View
						key={row.label}
						style={[styles.statRow, { borderColor: deck.divider }]}
					>
						<Text
							numberOfLines={1}
							style={[styles.statLabel, { color: deck.muted }]}
						>
							{row.label}
						</Text>
						<Text
							numberOfLines={1}
							style={[styles.statValue, { color: deck.text }]}
						>
							{row.value}
						</Text>
					</View>
				))}
			</View>
		</>
	)
}

export function TransitionPanel({
	info,
	width,
	height,
	debug,
	deck,
}: {
	info: TransitionInfo
	/** 卡片内容宽度 */
	width: number
	/** 卡片内容区高度（已扣掉标题栏和内边距），产品态按它挑图表档位 */
	height: number
	debug: boolean
	deck: TransitionDeckColors
}) {
	const { position, duration } = useProgress()
	const currentTrackId = useCurrentTrackId()
	const plan = info.plan

	const playheadMs =
		plan && info.phase !== 'skipped'
			? chartPlayheadMs(info, plan, position * 1000, currentTrackId)
			: null

	// 混音开始后播放器已经切到下一首，实时时长比队列里的元数据可靠
	const toTrackDuration =
		currentTrackId && info.toId && currentTrackId === info.toId
			? duration
			: undefined

	if (!plan) {
		return (
			<View style={[styles.empty, { height }]}>
				<Text style={{ color: deck.muted }}>这次没有可用的过渡计划。</Text>
			</View>
		)
	}

	// 详细分析内容天然很长，铺满可用高度整体滚动
	if (debug) {
		return (
			<ScrollView
				style={styles.scroll}
				contentContainerStyle={styles.content}
				showsVerticalScrollIndicator={false}
			>
				<DebugView
					info={info}
					plan={plan}
					playheadMs={playheadMs}
					width={width}
					deck={deck}
				/>
			</ScrollView>
		)
	}

	return (
		<ProductView
			info={info}
			plan={plan}
			playheadMs={playheadMs}
			width={width}
			height={height}
			toTrackDuration={toTrackDuration}
			deck={deck}
		/>
	)
}

const styles = StyleSheet.create({
	scroll: {
		flex: 1,
	},
	content: {
		gap: 10,
		paddingBottom: 8,
	},
	empty: {
		justifyContent: 'center',
	},
	legend: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 12,
	},
	legendItem: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 5,
	},
	legendDot: {
		width: 7,
		height: 7,
		borderRadius: 4,
	},
	legendLabel: {
		color: '#F7F4EF',
	},
	legendHint: {
		flex: 1,
		textAlign: 'right',
	},
	// Spotify 式混音台
	deck: {
		justifyContent: 'flex-start',
	},
	deckFooter: {
		marginTop: 'auto',
		gap: 12,
	},
	trackRow: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 10,
	},
	cover: {
		width: 32,
		height: 32,
		borderRadius: 6,
	},
	coverFallback: {
		alignItems: 'center',
		justifyContent: 'center',
	},
	trackText: {
		flex: 1,
		minWidth: 0,
		gap: 1,
	},
	trackTitleLine: {
		flexDirection: 'row',
		alignItems: 'baseline',
		gap: 6,
	},
	trackLabel: {
		fontSize: 10,
		fontWeight: '600',
	},
	trackTitle: {
		flexShrink: 1,
		fontSize: 13,
		fontWeight: '600',
	},
	trackArtist: {
		fontSize: 11,
	},
	trackDuration: {
		fontSize: 11,
		fontVariant: ['tabular-nums'],
	},
	deckNote: {
		fontSize: 11,
		marginTop: -4,
	},
	controls: {
		flexDirection: 'row',
		alignItems: 'center',
		borderTopWidth: StyleSheet.hairlineWidth,
		paddingTop: 10,
	},
	control: {
		flex: 1,
		gap: 2,
	},
	controlLabel: {
		fontSize: 10,
	},
	controlValue: {
		fontSize: 13,
		fontWeight: '600',
		fontVariant: ['tabular-nums'],
	},
	stats: {
		gap: 0,
	},
	statRow: {
		flexDirection: 'row',
		alignItems: 'baseline',
		justifyContent: 'space-between',
		gap: 12,
		paddingVertical: 6,
		borderTopWidth: StyleSheet.hairlineWidth,
	},
	statLabel: {
		fontSize: 11,
	},
	statValue: {
		flexShrink: 1,
		fontSize: 11,
		fontWeight: '600',
		fontVariant: ['tabular-nums'],
		textAlign: 'right',
	},
	chart: {
		marginTop: 2,
	},
})
