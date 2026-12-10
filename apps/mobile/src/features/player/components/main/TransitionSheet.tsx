import type {
	TransitionBeats,
	TransitionChoice,
	TransitionEnvelope,
	TransitionInfo,
	TransitionPlan,
} from '@bbplayer/orpheus'
import { Orpheus, useProgress } from '@bbplayer/orpheus'
import { TrueSheet } from '@lodev09/react-native-true-sheet'
import { Canvas, Line, Path, Skia, vec } from '@shopify/react-native-skia'
import { useMemo, useRef, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { Text, useTheme } from 'react-native-paper'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import Button from '@/components/common/Button'
import {
	beatSkipLabel,
	formatCountdown,
	skipReasonLabel,
	TRANSITION_MODE_LABELS,
	transitionEndMs,
} from '@/features/player/utils/transition'
import { toastAndLogError } from '@/utils/error-handling'

/** 图上过渡前后各留出的时间 */
const PAD_BEFORE_MS = 6000
const PAD_AFTER_MS = 5000

/** 纵轴范围（dB） */
const FLOOR_DB = -50

const LANE_HEIGHT = 72
const LANE_GAP = 10

interface Lane {
	/** 这首的媒体时间换算到图上时间（以过渡开始为 0，毫秒） */
	toChart: (mediaMs: number) => number
	/** 图上时间处这首的音量（0–1） */
	gain: (chartMs: number) => number
	envelope: TransitionEnvelope | null | undefined
	beats: TransitionBeats | null | undefined
}

/** 上一首：cut 之后按 auxSpeed 前进（对拍混音时可能被微调速度） */
function outgoingLane(plan: TransitionPlan, info: TransitionInfo): Lane {
	const speed = plan.auxSpeed ?? 1

	return {
		toChart: (ms) =>
			ms <= plan.cutMs ? ms - plan.cutMs : (ms - plan.cutMs) / speed,
		gain: (t) => {
			if (t < plan.outHoldMs) return 1

			if (plan.outFadeMs <= 0) return 0
			const x = (t - plan.outHoldMs) / plan.outFadeMs

			return x >= 1 ? 0 : Math.cos((x * Math.PI) / 2)
		},
		envelope: info.tail,
		beats: info.tailBeats,
	}
}

function incomingLane(plan: TransitionPlan, info: TransitionInfo): Lane {
	return {
		toChart: (ms) => plan.inOffsetMs + (ms - plan.inStartMs),
		gain: (t) => {
			if (t < plan.inOffsetMs) return 0

			if (plan.inFadeMs <= 0) return 1
			const x = (t - plan.inOffsetMs) / plan.inFadeMs

			return x >= 1 ? 1 : Math.sin((x * Math.PI) / 2)
		},
		envelope: info.head,
		beats: info.headBeats,
	}
}

function envelopePaths(
	lane: Lane,
	x: (t: number) => number,
	y: (db: number) => number,
	range: [number, number],
) {
	const raw = Skia.PathBuilder.Make()
	const audible = Skia.PathBuilder.Make()
	const env = lane.envelope

	if (!env) return { raw: raw.build(), audible: audible.build() }
	const base = y(FLOOR_DB)
	let started = false
	let lastX = 0

	for (let i = 0; i < env.db.length; i++) {
		const t = lane.toChart(env.startMs + i * env.stepMs)

		if (t < range[0] || t > range[1]) continue
		const db = Math.max(FLOOR_DB, env.db[i])
		const g = lane.gain(t)

		const gainDb =
			g <= 0 ? FLOOR_DB : Math.max(FLOOR_DB, db + 20 * Math.log10(g))

		const px = x(t)

		if (!started) {
			raw.moveTo(px, base)
			audible.moveTo(px, base)
			started = true
		}

		raw.lineTo(px, y(db))
		audible.lineTo(px, y(gainDb))
		lastX = px
	}

	if (started) {
		raw.lineTo(lastX, base)
		raw.close()
		audible.lineTo(lastX, base)
		audible.close()
	}

	return { raw: raw.build(), audible: audible.build() }
}

function beatTicks(lane: Lane, range: [number, number]) {
	const b = lane.beats

	if (!b || b.periodMs <= 0) return []
	const ticks: { t: number; bar: boolean }[] = []

	for (let i = 0; i < b.count; i++) {
		const ms = b.firstBeatMs + i * b.periodMs
		const t = lane.toChart(ms)

		if (t < range[0] || t > range[1]) continue

		const bar =
			b.downbeatMs !== null &&
			((Math.round((ms - b.downbeatMs) / b.periodMs) % 4) + 4) % 4 === 0

		ticks.push({ t, bar })
	}

	return ticks
}

function EnvelopeChart({
	info,
	plan,
	playheadMs,
}: {
	info: TransitionInfo
	plan: TransitionPlan
	/** 图上时间，不在过渡这首时为 null */
	playheadMs: number | null
}) {
	const { colors } = useTheme()
	const [width, setWidth] = useState(0)
	const height = LANE_HEIGHT * 2 + LANE_GAP

	const range: [number, number] = useMemo(
		() => [
			-PAD_BEFORE_MS,
			Math.max(
				transitionEndMs(plan) - plan.cutMs,
				plan.inOffsetMs + plan.inFadeMs,
			) + PAD_AFTER_MS,
		],
		[plan],
	)

	const drawing = useMemo(() => {
		if (width <= 0) return null
		const x = (t: number) => ((t - range[0]) / (range[1] - range[0])) * width

		const lanes = [outgoingLane(plan, info), incomingLane(plan, info)].map(
			(lane, index) => {
				const top = index * (LANE_HEIGHT + LANE_GAP)

				const y = (db: number) =>
					top + LANE_HEIGHT * (Math.max(FLOOR_DB, Math.min(0, db)) / FLOOR_DB)

				return {
					name: index === 0 ? 'out' : 'in',
					top,
					...envelopePaths(lane, x, y, range),
					ticks: beatTicks(lane, range).map((tick) => ({
						...tick,
						x: x(tick.t),
					})),
				}
			},
		)

		const outgoing = outgoingLane(plan, info)

		const bassSwap =
			plan.bassSwapMs !== null ? x(outgoing.toChart(plan.bassSwapMs)) : null

		return { x, lanes, bassSwap }
	}, [width, plan, info, range])

	return (
		<View
			style={{ height }}
			onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
		>
			{drawing && (
				<Canvas style={{ width, height }}>
					{drawing.lanes.map((lane) => {
						const color = lane.name === 'out' ? colors.primary : colors.tertiary

						return [
							...lane.ticks.map((tick) => (
								<Line
									key={`${lane.name}-tick-${tick.t}`}
									p1={vec(
										tick.x,
										lane.top + (tick.bar ? 0 : LANE_HEIGHT * 0.6),
									)}
									p2={vec(tick.x, lane.top + LANE_HEIGHT)}
									color={colors.outlineVariant}
									strokeWidth={tick.bar ? 1.5 : 1}
								/>
							)),
							<Path
								key={`${lane.name}-raw`}
								path={lane.raw}
								color={color}
								opacity={0.2}
							/>,
							<Path
								key={`${lane.name}-audible`}
								path={lane.audible}
								color={color}
								opacity={0.75}
							/>,
						]
					})}
					{drawing.bassSwap !== null && (
						<Path
							path={diamond(drawing.bassSwap, LANE_HEIGHT + LANE_GAP / 2, 5)}
							color={colors.secondary}
						/>
					)}
					{playheadMs !== null &&
						playheadMs >= range[0] &&
						playheadMs <= range[1] && (
							<Line
								p1={vec(drawing.x(playheadMs), 0)}
								p2={vec(drawing.x(playheadMs), height)}
								color={colors.onSurface}
								strokeWidth={1.5}
							/>
						)}
				</Canvas>
			)}
		</View>
	)
}

function diamond(cx: number, cy: number, r: number) {
	return Skia.PathBuilder.Make()
		.moveTo(cx, cy - r)
		.lineTo(cx + r, cy)
		.lineTo(cx, cy + r)
		.lineTo(cx - r, cy)
		.close()
		.build()
}

function describePlan(plan: TransitionPlan) {
	const lines: string[] = []

	if (plan.mode === 'beat_mix') {
		lines.push(
			`${plan.mixBeats ?? ''} 拍交接，第 ${Math.round(plan.mixBeats ? plan.mixBeats / 2 : 0)} 拍换低音`,
		)

		if (plan.auxSpeed !== null && Math.abs(plan.auxSpeed - 1) > 0.0005) {
			lines.push(`上一首微调速度 ${((plan.auxSpeed - 1) * 100).toFixed(1)}%`)
		}
	} else {
		const skip = beatSkipLabel(plan)

		if (skip) lines.push(`没有对拍：${skip}`)
	}

	if (plan.inStartMs > 500) {
		lines.push(`下一首从 ${formatCountdown(plan.inStartMs)} 开始`)
	}

	if (plan.source !== 'analyzed') lines.push('分析未完成，按默认时长过渡')

	return lines
}

/**
 * 过渡详情：两首重叠部分的响度包络（淡色为原始响度，实色为乘上音量曲线后），
 * 竖线是拍点和小节线，菱形是换低音的位置；底部可以关闭这次过渡或改用普通淡化。
 * 打开时才挂载，关掉后卸载。
 */
export function TransitionSheet({
	info,
	onDismissed,
}: {
	info: TransitionInfo
	onDismissed: () => void
}) {
	const { colors } = useTheme()
	const sheet = useRef<TrueSheet>(null)
	const insets = useSafeAreaInsets()
	const { position } = useProgress()
	const [busy, setBusy] = useState(false)
	const plan = info.plan

	const choose = async (choice: TransitionChoice) => {
		if (busy) return
		setBusy(true)

		try {
			const ok = await Orpheus.setTransitionChoice(choice)

			if (!ok)
				toastAndLogError('过渡已经开始，无法更改', null, 'Player.Transition')
		} catch (error) {
			toastAndLogError('更改过渡失败', error, 'Player.Transition')
		} finally {
			setBusy(false)
		}
	}

	const inTransition = info.phase === 'mixing' || info.phase === 'done'

	const playheadMs =
		plan &&
		(info.phase === 'planned' ||
			info.phase === 'armed' ||
			info.phase === 'mixing')
			? outgoingLane(plan, info).toChart(position * 1000)
			: null

	return (
		<TrueSheet
			ref={sheet}
			name='playerTransitionSheet'
			detents={['auto']}
			initialDetentIndex={0}
			cornerRadius={24}
			backgroundColor={colors.elevation.level1}
			onDidDismiss={onDismissed}
		>
			<View style={[styles.container, { paddingBottom: 24 + insets.bottom }]}>
				<Text variant='titleMedium'>
					{plan ? TRANSITION_MODE_LABELS[plan.mode] : '过渡'}
				</Text>
				{info.phase === 'skipped' && (
					<Text style={{ color: colors.onSurfaceVariant }}>
						这次不过渡：{skipReasonLabel(info.skipReason)}
					</Text>
				)}
				{plan &&
					describePlan(plan).map((line) => (
						<Text
							key={line}
							variant='bodyMedium'
							style={{ color: colors.onSurfaceVariant }}
						>
							{line}
						</Text>
					))}
				{plan && (
					<View style={styles.chart}>
						<Text
							variant='labelSmall'
							style={{ color: colors.primary }}
						>
							当前
						</Text>
						<EnvelopeChart
							info={info}
							plan={plan}
							playheadMs={playheadMs}
						/>
						<Text
							variant='labelSmall'
							style={{ color: colors.tertiary, alignSelf: 'flex-end' }}
						>
							下一首
						</Text>
					</View>
				)}
				{!inTransition && (
					<View style={styles.actions}>
						{info.userChoice ? (
							<Button
								mode='outlined'
								disabled={busy}
								onPress={() => void choose('auto')}
							>
								恢复自动
							</Button>
						) : (
							<>
								{plan?.mode === 'beat_mix' && (
									<Button
										mode='outlined'
										disabled={busy}
										onPress={() => void choose('plain')}
									>
										改用普通淡化
									</Button>
								)}
								<Button
									mode='outlined'
									disabled={busy}
									onPress={() => void choose('skip')}
								>
									这次不过渡
								</Button>
							</>
						)}
					</View>
				)}
			</View>
		</TrueSheet>
	)
}

const styles = StyleSheet.create({
	container: {
		padding: 20,
		gap: 6,
	},
	chart: {
		marginTop: 12,
		gap: 4,
	},
	actions: {
		flexDirection: 'row',
		justifyContent: 'flex-end',
		gap: 8,
		marginTop: 16,
	},
})
