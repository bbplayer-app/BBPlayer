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
	bandsIsolated,
	ENVELOPE_CHART_HEIGHT,
	TransitionEnvelopeChart,
	TransitionMixWave,
} from '@/features/player/components/main/TransitionCharts'
import type { TransitionDeckColors } from '@/features/player/components/main/transitionDeckTheme'
import {
	beatSkipLabel,
	echoSkipLabel,
	formatCountdown,
	formatMediaTime,
	halvedLabel,
	transitionSummary,
} from '@/features/player/utils/transition'
import useCurrentTrackId from '@/hooks/player/useCurrentTrackId'
import { usePlayerQueue } from '@/hooks/queries/orpheus'
import usePlayerStore from '@/hooks/stores/usePlayerStore'

const EMPTY_QUEUE: OrpheusTrack[] = []

function beatBpm(periodMs: number | undefined) {
	if (!periodMs || periodMs <= 0) return null

	return Math.round(60000 / periodMs)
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
		return plan.inOffsetMs + (positionMs - plan.inStartMs)
	}

	if (currentTrackId && info.fromId && currentTrackId !== info.fromId) {
		return null
	}

	const speed = plan.auxSpeed ?? 1

	return positionMs <= plan.cutMs
		? positionMs - plan.cutMs
		: (positionMs - plan.cutMs) / speed
}

function planStats(info: TransitionInfo, plan: TransitionPlan) {
	const tailBpm = beatBpm(info.tailBeats?.periodMs)
	const headBpm = beatBpm(info.headBeats?.periodMs)

	const rows: { label: string; value: string }[] = [
		{ label: '切点', value: formatMediaTime(plan.cutMs) },
		{
			label: '淡出',
			value: `${(plan.outHoldMs / 1000).toFixed(1)}s + ${(plan.outFadeMs / 1000).toFixed(1)}s`,
		},
		{
			label: '进入',
			value: `${(plan.inOffsetMs / 1000).toFixed(1)}s + ${(plan.inFadeMs / 1000).toFixed(1)}s`,
		},
		{
			label: '下一首起点',
			value: plan.inStartMs >= 1000 ? formatMediaTime(plan.inStartMs) : '开头',
		},
		{
			label: '换低音',
			value: plan.bassSwapMs !== null ? formatMediaTime(plan.bassSwapMs) : '无',
		},
		{
			label: '隔离',
			value: bandsIsolated(plan) ? 'LR4 低/中/高' : '未启用',
		},
		{
			label: '回声间隔',
			value:
				plan.echoDelayMs !== null
					? `${(plan.echoDelayMs / 1000).toFixed(2)}s`
					: '—',
		},
		{
			label: '回声点',
			value:
				plan.mode === 'echo_out'
					? plan.echoBackMs
						? `退 ${(plan.echoBackMs / 1000).toFixed(1)}s`
						: '小节末尾'
					: '—',
		},
		{
			label: '人声概率',
			value:
				plan.echoVocal !== null ? `${Math.round(plan.echoVocal * 100)}%` : '—',
		},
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
					? `x${plan.auxSpeed.toFixed(3)}`
					: '不变',
		},
		{
			label: '拍速差',
			value:
				plan.tempoDiffPct !== null ? `${plan.tempoDiffPct.toFixed(2)}%` : '—',
		},
		{
			label: '节拍',
			value: tailBpm && headBpm ? `${tailBpm} / ${headBpm} BPM` : '未分析',
		},
		{
			label: '网格',
			value: `${plan.tailGrid ?? '—'} / ${plan.headGrid ?? '—'}`,
		},
		{ label: '来源', value: plan.source },
	]

	if (plan.beatSkip) {
		rows.push({ label: '跳过对拍', value: plan.beatSkip })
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

function TrackRow({
	track,
	accent,
	bpm,
	deck,
}: {
	track: OrpheusTrack | undefined
	accent: string
	bpm: number | null
	deck: TransitionDeckColors
}) {
	const duration = formatTrackDuration(track?.duration)

	return (
		<View style={styles.trackRow}>
			<View style={[styles.trackAccent, { backgroundColor: accent }]} />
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
						size={18}
						color={deck.muted}
					/>
				</View>
			)}
			<View style={styles.trackText}>
				<Text
					numberOfLines={1}
					style={[styles.trackTitle, { color: deck.text }]}
				>
					{track?.title ?? '未知曲目'}
				</Text>
				<Text
					numberOfLines={1}
					style={[styles.trackArtist, { color: deck.muted }]}
				>
					{track?.artist ?? '未知作者'}
				</Text>
			</View>
			<View style={styles.trackMeta}>
				{bpm !== null && (
					<View style={styles.bpmBadge}>
						<Text style={[styles.bpmText, { color: accent }]}>{bpm} BPM</Text>
					</View>
				)}
				{duration !== null && (
					<Text style={[styles.trackDuration, { color: deck.muted }]}>
						{duration}
					</Text>
				)}
			</View>
		</View>
	)
}

function DeckControl({
	label,
	value,
	accent,
	deck,
}: {
	label: string
	value: string
	accent: string
	deck: TransitionDeckColors
}) {
	return (
		<View style={styles.control}>
			<Text
				variant='labelSmall'
				style={[styles.controlLabel, { color: accent }]}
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
	deck,
}: {
	info: TransitionInfo
	plan: TransitionPlan
	playheadMs: number | null
	width: number
	deck: TransitionDeckColors
}) {
	const { data: queue = EMPTY_QUEUE } = usePlayerQueue()
	const currentTrack = usePlayerStore((state) => state.orpheusTrack)

	const fromTrack =
		queue.find((track) => track.id === info.fromId) ??
		(currentTrack && currentTrack.id === info.fromId ? currentTrack : undefined)

	const toTrack = queue.find((track) => track.id === info.toId)

	const overlap = Math.max(
		0,
		plan.outHoldMs + plan.outFadeMs - Math.max(0, plan.inOffsetMs),
	)

	const bassSwapOffset =
		plan.bassSwapMs !== null ? plan.bassSwapMs - plan.cutMs : null

	const skip = plan.mode === 'beat_mix' ? null : beatSkipLabel(plan.beatSkip)

	return (
		<View style={styles.deck}>
			<TransitionMixWave
				info={info}
				plan={plan}
				playheadMs={playheadMs}
				width={width}
				deck={deck}
			/>
			<View style={styles.tracks}>
				<TrackRow
					track={fromTrack}
					accent={deck.outgoing}
					bpm={beatBpm(info.tailBeats?.periodMs)}
					deck={deck}
				/>
				<TrackRow
					track={toTrack}
					accent={deck.incoming}
					bpm={beatBpm(info.headBeats?.periodMs)}
					deck={deck}
				/>
			</View>
			{skip && (
				<Text
					numberOfLines={2}
					style={[styles.deckNote, { color: deck.muted }]}
				>
					没有对拍 · {skip}
				</Text>
			)}
			<View
				style={[
					styles.controls,
					{ backgroundColor: deck.control, borderColor: deck.divider },
				]}
			>
				<DeckControl
					label='切点'
					accent={deck.outgoing}
					value={formatCountdown(plan.cutMs)}
					deck={deck}
				/>
				<View
					style={[styles.controlDivider, { backgroundColor: deck.divider }]}
				/>
				<DeckControl
					label='重叠'
					accent={deck.accent}
					value={overlap > 0 ? `${(overlap / 1000).toFixed(1)}s` : '—'}
					deck={deck}
				/>
				<View
					style={[styles.controlDivider, { backgroundColor: deck.divider }]}
				/>
				{plan.mode === 'echo_out' ? (
					<DeckControl
						label='回声'
						accent={deck.incoming}
						value={
							plan.echoDelayMs !== null
								? `${(plan.echoDelayMs / 1000).toFixed(2)}s`
								: '—'
						}
						deck={deck}
					/>
				) : (
					<DeckControl
						label='换低音'
						accent={deck.incoming}
						value={
							bassSwapOffset !== null
								? `+${(bassSwapOffset / 1000).toFixed(1)}s`
								: '不换'
						}
						deck={deck}
					/>
				)}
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
	const summary = transitionSummary(info)

	return (
		<>
			<Text
				numberOfLines={1}
				style={[styles.debugSectionLabel, { color: deck.muted }]}
			>
				{summary.join(' · ') || '计划参数'}
			</Text>
			<View style={styles.stats}>
				{stats.map((row) => (
					<View
						key={row.label}
						style={[
							styles.statCard,
							{ backgroundColor: deck.control, borderColor: deck.divider },
						]}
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
		</>
	)
}

export function TransitionPanel({
	info,
	width,
	debug,
	deck,
	onContentHeight,
}: {
	info: TransitionInfo
	/** 卡片内容宽度 */
	width: number
	debug: boolean
	deck: TransitionDeckColors
	/** 面板内容的实际高度，用于让卡片贴合内容 */
	onContentHeight?: (height: number) => void
}) {
	const { position } = useProgress()
	const currentTrackId = useCurrentTrackId()
	const plan = info.plan

	const playheadMs =
		plan && info.phase !== 'skipped'
			? chartPlayheadMs(info, plan, position * 1000, currentTrackId)
			: null

	return (
		<ScrollView
			style={styles.scroll}
			contentContainerStyle={styles.content}
			showsVerticalScrollIndicator={false}
			onContentSizeChange={(_width, height) => onContentHeight?.(height)}
		>
			{plan ? (
				debug ? (
					<DebugView
						info={info}
						plan={plan}
						playheadMs={playheadMs}
						width={width}
						deck={deck}
					/>
				) : (
					<ProductView
						info={info}
						plan={plan}
						playheadMs={playheadMs}
						width={width}
						deck={deck}
					/>
				)
			) : (
				<Text style={{ color: deck.muted }}>这次没有可用的过渡计划。</Text>
			)}
		</ScrollView>
	)
}

const styles = StyleSheet.create({
	scroll: {
		flex: 1,
	},
	content: {
		gap: 10,
		paddingBottom: 4,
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
		gap: 10,
	},
	tracks: {
		gap: 6,
	},
	trackRow: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 10,
		minHeight: 44,
	},
	trackAccent: {
		width: 3,
		height: 30,
		borderRadius: 2,
	},
	cover: {
		width: 40,
		height: 40,
		borderRadius: 8,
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
	trackTitle: {
		fontSize: 14,
		fontWeight: '600',
	},
	trackArtist: {
		fontSize: 12,
	},
	trackMeta: {
		alignItems: 'flex-end',
		gap: 3,
	},
	bpmBadge: {
		paddingHorizontal: 5,
		paddingVertical: 1,
		borderRadius: 4,
		backgroundColor: 'rgba(255, 255, 255, 0.07)',
	},
	bpmText: {
		fontSize: 10,
		fontWeight: '600',
		fontVariant: ['tabular-nums'],
	},
	trackDuration: {
		fontSize: 11,
		fontVariant: ['tabular-nums'],
	},
	deckNote: {
		fontSize: 11,
		marginTop: -2,
	},
	controls: {
		flexDirection: 'row',
		alignItems: 'center',
		borderRadius: 16,
		borderWidth: 1,
		paddingVertical: 9,
	},
	control: {
		flex: 1,
		alignItems: 'center',
		gap: 2,
		paddingHorizontal: 4,
	},
	controlLabel: {
		fontSize: 10,
		fontWeight: '600',
	},
	controlValue: {
		fontSize: 13,
		fontWeight: '600',
		fontVariant: ['tabular-nums'],
	},
	controlDivider: {
		width: 1,
		height: 24,
	},
	debugSectionLabel: {
		fontSize: 10,
		fontWeight: '600',
		letterSpacing: 0.6,
		marginTop: -2,
	},
	stats: {
		flexDirection: 'row',
		flexWrap: 'wrap',
		gap: 6,
	},
	statCard: {
		width: '32%',
		gap: 1,
		paddingHorizontal: 7,
		paddingVertical: 5,
		borderRadius: 8,
		borderWidth: 1,
	},
	statLabel: {
		fontSize: 9,
	},
	statValue: {
		fontSize: 11,
		fontWeight: '600',
		fontVariant: ['tabular-nums'],
	},
	chart: {
		marginTop: 2,
	},
})
