import type {
	TransitionBeats,
	TransitionEnvelope,
	TransitionInfo,
	TransitionPlan,
} from '@bbplayer/orpheus'
import { Canvas, Line, Path, Skia, vec } from '@shopify/react-native-skia'
import { useMemo } from 'react'
import { View } from 'react-native'
import { Text } from 'react-native-paper'

import type { TransitionDeckColors } from '@/features/player/components/main/transitionDeckTheme'
import { transitionEndMs } from '@/features/player/utils/transition'

/**
 * 混音波形的三档密度：卡片矮的时候换更简洁的表达，而不是把图表裁掉。
 * 有换低音时下面多一条低音交接带，中高频的交接交给文字说明。
 */
export type MixDensity = 'full' | 'compact' | 'minimal'

interface MixDensityConfig {
	laneHeight: number
	laneGap: number
	/** 低音交接带的高度 */
	stripeHeight: number
}

const MIX_DENSITY: Record<MixDensity, MixDensityConfig> = {
	full: { laneHeight: 62, laneGap: 10, stripeHeight: 22 },
	compact: { laneHeight: 46, laneGap: 8, stripeHeight: 20 },
	minimal: { laneHeight: 0, laneGap: 0, stripeHeight: 22 },
}

const MIX_TOP = 4

/** 低音交接带左边留一条给标签 */
const BAND_GUTTER = 34

interface MixLayout {
	height: number
	plotLeft: number
	laneHeight: number
	laneGap: number
	laneTopCenter: number
	laneBottomCenter: number
	stripTop: number
	stripHeight: number
	showLanes: boolean
	showBands: boolean
}

/** 按密度和计划算图表各块的位置，卡片高度只和这些数字有关 */
function mixLayout(plan: TransitionPlan, density: MixDensity): MixLayout {
	const config = MIX_DENSITY[density]
	const showBands = bandsIsolated(plan)
	// 没有低音交接时两条轨道就是全部信息，任何密度下都留着
	const showLanes = showBands ? config.laneHeight > 0 : true
	const laneHeight = showLanes ? Math.max(config.laneHeight, 44) : 0
	const laneGap = showLanes ? config.laneGap : 0
	const laneTopCenter = MIX_TOP + laneHeight / 2
	const laneBottomCenter = MIX_TOP + laneHeight + laneGap + laneHeight / 2

	const lanesBottom = showLanes
		? MIX_TOP + laneHeight * 2 + laneGap
		: MIX_TOP - 6

	const stripTop = showBands ? lanesBottom + (showLanes ? 12 : 0) : 0
	const stripHeight = showBands ? config.stripeHeight : 0
	const bottom = showBands ? stripTop + stripHeight : lanesBottom

	return {
		height: bottom + 4,
		plotLeft: showBands ? BAND_GUTTER : 0,
		laneHeight,
		laneGap,
		laneTopCenter,
		laneBottomCenter,
		stripTop,
		stripHeight,
		showLanes,
		showBands,
	}
}

/** 这个计划在某个密度下要多高，用来挑档位 */
export function mixWaveHeight(plan: TransitionPlan, density: MixDensity) {
	return mixLayout(plan, density).height
}

/** 换低音交叉时长，和原生 BASS_SWAP_RAMP_US 一致 */
const BASS_SWAP_RAMP_MS = 60

/** 三段隔离下上一首中频在换低音后收掉的比例，和原生 OUT_MID_SHARE 一致 */
const OUT_MID_SHARE = 0.6

/** 回声收尾时原声收掉的时长 = 回声间隔 / 这个数，和原生一致 */
const ECHO_DRY_FADE_DIVISOR = 25

/** 回声返回时的干湿比，和原生 EchoOut.WET 一致 */
const ECHO_WET = 0.8

/** 调试包络图两条轨道的高度 */
const ENVELOPE_LANE_HEIGHT = 58
const ENVELOPE_LANE_GAP = 8

export const ENVELOPE_CHART_HEIGHT =
	ENVELOPE_LANE_HEIGHT * 2 + ENVELOPE_LANE_GAP

/** 图上过渡前后各留出的时间 */
const PAD_BEFORE_MS = 6000
const PAD_AFTER_MS = 4000

/** 纵轴范围（dB） */
const FLOOR_DB = -50

function chartRange(plan: TransitionPlan): [number, number] {
	const transitionLength = transitionEndMs(plan) - plan.cutMs

	const lastSound = Math.max(
		transitionLength,
		plan.inOffsetMs + Math.max(plan.inFadeMs, 1500),
	)

	return [-PAD_BEFORE_MS, lastSound + PAD_AFTER_MS]
}

/** 混音波形把镜头拉近到过渡附近，前后留白比调试图少 */
function mixRange(plan: TransitionPlan): [number, number] {
	const transitionLength = transitionEndMs(plan) - plan.cutMs

	const lastSound = Math.max(
		transitionLength,
		plan.inOffsetMs + Math.max(plan.inFadeMs, 1500),
	)

	return [-Math.min(5000, Math.max(3200, lastSound * 0.6)), lastSound + 2600]
}

/** 上一首的媒体时间换算到图上时间（0 是切点） */
function outgoingChartTime(plan: TransitionPlan, mediaMs: number) {
	const speed = plan.auxSpeed ?? 1

	return mediaMs <= plan.cutMs
		? mediaMs - plan.cutMs
		: (mediaMs - plan.cutMs) / speed
}

function outgoingGain(plan: TransitionPlan, t: number) {
	if (t < plan.outHoldMs) return 1

	if (plan.outFadeMs <= 0) return 0
	const x = (t - plan.outHoldMs) / plan.outFadeMs

	return x >= 1 ? 0 : Math.cos((x * Math.PI) / 2)
}

function incomingGain(plan: TransitionPlan, t: number) {
	if (t < plan.inOffsetMs) return 0

	if (plan.inFadeMs <= 0) return 1
	const x = (t - plan.inOffsetMs) / plan.inFadeMs

	return x >= 1 ? 1 : Math.sin((x * Math.PI) / 2)
}

/** 回声返回的增益；不是回声收尾时为 null */
function echoWetGain(plan: TransitionPlan, t: number) {
	if (plan.mode !== 'echo_out' || !plan.echoDelayMs) return null

	if (t < plan.outHoldMs) return 1

	const f = t - plan.outHoldMs

	if (f >= plan.outFadeMs) return 0

	return Math.cos((f / plan.outFadeMs) * (Math.PI / 2))
}

/** 回声收尾时上一首的原声：保持结束后的二三十毫秒里很快收掉，只剩回声 */
function outgoingDryGain(plan: TransitionPlan, t: number) {
	const echo = echoWetGain(plan, t)

	if (echo === null) return outgoingGain(plan, t)

	if (t < plan.outHoldMs) return 1

	const len = Math.max(1, (plan.echoDelayMs ?? 0) / ECHO_DRY_FADE_DIVISOR)
	const f = t - plan.outHoldMs

	if (f >= len) return 0

	return Math.cos((f / len) * (Math.PI / 2))
}

/** 上一首实际听到的增益：回声收尾时是原声加上回声 */
function outgoingAudibleGain(plan: TransitionPlan, t: number) {
	const echo = echoWetGain(plan, t)

	if (echo === null) return outgoingGain(plan, t)

	return Math.min(1, outgoingDryGain(plan, t) + echo * ECHO_WET)
}

/** 对拍混音里有换低音才走原生三段隔离（BandIsolator） */
export function bandsIsolated(plan: TransitionPlan) {
	return plan.mode === 'beat_mix' && plan.bassSwapMs !== null
}

/** [from] 到 [to] 之间 0 到 1 的等功率推子，和原生 TransitionShape.smoothRamp 一致 */
function smoothRamp(t: number, from: number, to: number) {
	if (t <= from) return 0

	if (to <= from || t >= to) return 1

	return Math.sin((Math.PI / 2) * ((t - from) / (to - from)))
}

/** 上一首的低音增益：换低音那拍前后各 30ms 从 1 降到 0 */
function outgoingLow(plan: TransitionPlan, t: number) {
	if (plan.bassSwapMs === null) return 1
	// 原生给的换低音时间是相对切点的偏移，就是图上的时间
	const start = plan.bassSwapMs - BASS_SWAP_RAMP_MS / 2

	if (t <= start) return 1

	if (t >= start + BASS_SWAP_RAMP_MS) return 0

	return 1 - (t - start) / BASS_SWAP_RAMP_MS
}

/**
 * 三段隔离下每个 deck 的低 / 中 / 高增益（已乘上整体淡入淡出）。
 *
 * 原生里下一首高频一进来就在，中频推到换低音才满，低音等换低音那拍才放；
 * 上一首反过来：低音先交出去，中频在淡出前半段收掉，高频跟着整体淡出走到最后。
 */
function bandLevels(plan: TransitionPlan, side: 'out' | 'in') {
	const master =
		side === 'out'
			? (t: number) => outgoingGain(plan, t)
			: (t: number) => incomingGain(plan, t)

	const swap = plan.bassSwapMs ?? 0

	const swapStart = swap - BASS_SWAP_RAMP_MS / 2
	const swapEnd = swap + BASS_SWAP_RAMP_MS / 2
	const end = plan.outHoldMs + plan.outFadeMs
	const midOutDone = swapEnd + Math.max(1, (end - swapEnd) * OUT_MID_SHARE)

	return (t: number): [number, number, number] => {
		const m = master(t)
		const low = side === 'out' ? outgoingLow(plan, t) : 1 - outgoingLow(plan, t)

		const mid =
			side === 'out'
				? 1 - smoothRamp(t, swapEnd, midOutDone)
				: smoothRamp(t, plan.inOffsetMs, swapStart)

		return [m * low, m * mid, m]
	}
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

/** 波形竖条之间的最小间距（dp），再密就糊成一块 */
const MIN_BAR_GAP = 2.2

/**
 * 响度包络画成一排竖条。步长比像素还密时按像素抽点，
 * 否则几千个点会堆成一块实心矩形，也白白拖慢绘制。
 */
function mixBars(
	envelope: TransitionEnvelope | null | undefined,
	toChart: (mediaMs: number) => number,
	centerY: number,
	width: number,
	range: [number, number],
	laneHeight: number,
	/** 只画这一段里的响度，坐标仍按 range 映射 */
	visible: [number, number] = range,
) {
	const builder = Skia.PathBuilder.Make()

	if (!envelope || envelope.db.length === 0) return null

	const span = range[1] - range[0]
	const toX = (t: number) => ((t - range[0]) / span) * width
	// 固定步长抽点：按采样间距算，不按“离上一根多远”增量判断，
	// 否则时间轴轻微伸缩就能让阈值在相邻采样之间来回跨，疏密会突变。
	const stepPx = Math.abs((envelope.stepMs / span) * width)
	const stride = Math.max(1, Math.ceil(MIN_BAR_GAP / Math.max(stepPx, 0.001)))

	for (let i = 0; i < envelope.db.length; i += stride) {
		const t = toChart(envelope.startMs + i * envelope.stepMs)

		if (t < visible[0] || t > visible[1]) continue
		const x = toX(t)

		const db = Math.max(FLOOR_DB, envelope.db[i])
		const amp = Math.max(0, Math.min(1, (db - FLOOR_DB) / -FLOOR_DB))
		const h = Math.max(1.5, amp ** 0.75 * laneHeight * 0.88)

		builder.moveTo(x, centerY - h / 2)
		builder.lineTo(x, centerY + h / 2)
	}

	return builder.build()
}

/**
 * 增益曲线在两条轨道之间穿插：上一首从上线滑到下线，下一首反过来，
 * 交叉点就是两首音量相等的时候。
 */
function mixCurvePath(
	width: number,
	range: [number, number],
	gain: (t: number) => number,
	toY: (g: number) => number,
) {
	const builder = Skia.PathBuilder.Make()
	const span = range[1] - range[0]
	const step = Math.max(12, span / 160)
	let started = false

	for (let t = range[0]; t <= range[1] + step; t += step) {
		const at = Math.min(t, range[1])
		const x = ((at - range[0]) / span) * width
		const y = toY(gain(at))

		if (!started) {
			builder.moveTo(x, y)
			started = true
		} else {
			builder.lineTo(x, y)
		}

		if (at >= range[1]) break
	}

	return builder.build()
}

/**
 * 播放页的混音波形：上下两条响度轨道、两条交叉增益曲线、切点和换低音标记，
 * 中间的圆钮跟随播放进度，和 Spotify 的 DJ 混音台一致。
 */
export function TransitionMixWave({
	info,
	plan,
	playheadMs,
	width,
	deck,
	density = 'full',
}: {
	info: TransitionInfo
	plan: TransitionPlan
	/** 图上时间，不在图上时为 null */
	playheadMs: number | null
	width: number
	deck: TransitionDeckColors
	/** 卡片矮时换更简洁的一档，而不是把图表裁掉 */
	density?: MixDensity
}) {
	const range = useMemo(() => mixRange(plan), [plan])
	const layout = useMemo(() => mixLayout(plan, density), [plan, density])
	const { height, plotLeft } = layout
	const plotWidth = width - plotLeft
	const isolated = layout.showBands
	const { laneHeight, laneGap, laneTopCenter, laneBottomCenter } = layout
	const { stripTop, stripHeight } = layout

	const drawing = useMemo(() => {
		const span = range[1] - range[0]
		const toX = (t: number) => plotLeft + ((t - range[0]) / span) * plotWidth
		const laneSpan = laneBottomCenter - laneTopCenter
		const outBands = bandLevels(plan, 'out')
		const inBands = bandLevels(plan, 'in')
		const stripY = (g: number) => stripHeight - 1.5 - g * (stripHeight - 3)

		// 上一首淡出结束后就没声音了，波形不再往右画
		const tailRange: [number, number] = [
			range[0],
			Math.min(range[1], transitionEndMs(plan) - plan.cutMs),
		]

		return {
			toX,
			topBars: layout.showLanes
				? mixBars(
						info.tail,
						(ms) => outgoingChartTime(plan, ms),
						laneTopCenter,
						plotWidth,
						range,
						laneHeight,
						tailRange,
					)
				: null,
			bottomBars: layout.showLanes
				? mixBars(
						info.head,
						(ms) => plan.inOffsetMs + (ms - plan.inStartMs),
						laneBottomCenter,
						plotWidth,
						range,
						laneHeight,
					)
				: null,
			outgoingCurve: mixCurvePath(
				plotWidth,
				range,
				(t) => outgoingDryGain(plan, t),
				(g) => laneTopCenter + (1 - g) * laneSpan,
			),
			echoCurve:
				plan.mode === 'echo_out'
					? mixCurvePath(
							plotWidth,
							range,
							(t) => (echoWetGain(plan, t) ?? 0) * ECHO_WET,
							(g) => laneTopCenter + (1 - g) * laneSpan,
						)
					: null,
			incomingCurve: mixCurvePath(
				plotWidth,
				range,
				(t) => incomingGain(plan, t),
				(g) => laneBottomCenter - g * laneSpan,
			),
			// 只画低音这一条交接带：中频和高频的交接交给文字说明
			lowOut: mixCurvePath(plotWidth, range, (t) => outBands(t)[0], stripY),
			lowIn: mixCurvePath(plotWidth, range, (t) => inBands(t)[0], stripY),
			cutX: toX(0),
			bassSwapX: plan.bassSwapMs !== null ? toX(plan.bassSwapMs) : null,
		}
	}, [
		info.head,
		info.tail,
		laneBottomCenter,
		laneHeight,
		laneTopCenter,
		layout.showLanes,
		plan,
		plotLeft,
		plotWidth,
		range,
		stripHeight,
	])

	const playheadX = playheadMs !== null ? drawing.toX(playheadMs) : null

	const playheadVisible =
		playheadX !== null && playheadX >= 0 && playheadX <= width

	return (
		<View style={{ width, height }}>
			{layout.showLanes && (
				<>
					<View
						style={{
							position: 'absolute',
							left: 0,
							right: 0,
							top: MIX_TOP,
							height: laneHeight,
							borderRadius: 10,
							backgroundColor: deck.lane,
						}}
					/>
					<View
						style={{
							position: 'absolute',
							left: 0,
							right: 0,
							top: MIX_TOP + laneHeight + laneGap,
							height: laneHeight,
							borderRadius: 10,
							backgroundColor: deck.lane,
						}}
					/>
				</>
			)}
			<Canvas
				style={{
					position: 'absolute',
					left: plotLeft,
					top: 0,
					width: plotWidth,
					height,
				}}
			>
				{drawing.topBars && (
					<Path
						path={drawing.topBars}
						color={deck.outgoing}
						opacity={0.32}
						strokeWidth={2}
						strokeCap='round'
						style='stroke'
					/>
				)}
				{drawing.bottomBars && (
					<Path
						path={drawing.bottomBars}
						color={deck.incoming}
						opacity={0.32}
						strokeWidth={2}
						strokeCap='round'
						style='stroke'
					/>
				)}
				{layout.showLanes && (
					<Line
						p1={vec(drawing.cutX - plotLeft, MIX_TOP)}
						p2={vec(
							drawing.cutX - plotLeft,
							MIX_TOP + laneHeight * 2 + laneGap,
						)}
						color='#FFFFFF'
						opacity={0.18}
						strokeWidth={1}
					/>
				)}
				{layout.showLanes && (
					<Path
						path={drawing.outgoingCurve}
						color={deck.outgoing}
						strokeWidth={1.5}
						strokeCap='round'
						strokeJoin='round'
						style='stroke'
					/>
				)}
				{layout.showLanes && drawing.echoCurve && (
					<Path
						path={drawing.echoCurve}
						color={deck.outgoing}
						opacity={0.35}
						strokeWidth={1}
						strokeCap='round'
						strokeJoin='round'
						style='stroke'
					/>
				)}
				{layout.showLanes && (
					<Path
						path={drawing.incomingCurve}
						color={deck.incoming}
						strokeWidth={1.5}
						strokeCap='round'
						strokeJoin='round'
						style='stroke'
					/>
				)}
			</Canvas>
			{isolated && (
				<>
					<View
						style={{
							position: 'absolute',
							left: plotLeft,
							right: 0,
							top: stripTop,
							height: stripHeight,
							borderRadius: 6,
							backgroundColor: deck.lane,
						}}
					/>
					<View
						pointerEvents='none'
						style={{
							position: 'absolute',
							left: 0,
							width: BAND_GUTTER - 8,
							top: stripTop,
							height: stripHeight,
							justifyContent: 'center',
						}}
					>
						<Text
							numberOfLines={1}
							style={{
								fontSize: 10,
								color: deck.muted,
								textAlign: 'right',
							}}
						>
							低音
						</Text>
					</View>
					<Canvas
						style={{
							position: 'absolute',
							left: plotLeft,
							top: stripTop,
							width: plotWidth,
							height: stripHeight,
						}}
					>
						{drawing.bassSwapX !== null && drawing.bassSwapX >= plotLeft && (
							<Line
								p1={vec(drawing.bassSwapX - plotLeft, 0)}
								p2={vec(drawing.bassSwapX - plotLeft, stripHeight)}
								color='#FFFFFF'
								opacity={0.16}
								strokeWidth={1}
							/>
						)}
						<Path
							path={drawing.lowOut}
							color={deck.outgoing}
							strokeWidth={1.5}
							strokeCap='round'
							strokeJoin='round'
							style='stroke'
						/>
						<Path
							path={drawing.lowIn}
							color={deck.incoming}
							strokeWidth={1.5}
							strokeCap='round'
							strokeJoin='round'
							style='stroke'
						/>
					</Canvas>
				</>
			)}
			{playheadVisible && (
				<View
					pointerEvents='none'
					style={{
						position: 'absolute',
						left: playheadX - 0.75,
						top: MIX_TOP,
						width: 1.5,
						height: height - MIX_TOP,
						backgroundColor: 'rgba(255, 255, 255, 0.55)',
					}}
				/>
			)}
		</View>
	)
}

interface EnvelopeLane {
	toChart: (mediaMs: number) => number
	gain: (chartMs: number) => number
	envelope: TransitionEnvelope | null | undefined
	beats: TransitionBeats | null | undefined
}

function outgoingLane(
	plan: TransitionPlan,
	info: TransitionInfo,
): EnvelopeLane {
	return {
		toChart: (ms) => outgoingChartTime(plan, ms),
		gain: (t) => outgoingAudibleGain(plan, t),
		envelope: info.tail,
		beats: info.tailBeats,
	}
}

function incomingLane(
	plan: TransitionPlan,
	info: TransitionInfo,
): EnvelopeLane {
	return {
		toChart: (ms) => plan.inOffsetMs + (ms - plan.inStartMs),
		gain: (t) => incomingGain(plan, t),
		envelope: info.head,
		beats: info.headBeats,
	}
}

function envelopePaths(
	lane: EnvelopeLane,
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

function beatTicks(lane: EnvelopeLane, range: [number, number]) {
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

/**
 * 调试图：淡色是原始响度，实色是乘上音量曲线后的响度；
 * 竖线是拍点和小节线，菱形是换低音的位置。
 */
export function TransitionEnvelopeChart({
	info,
	plan,
	playheadMs,
	width,
	deck,
}: {
	info: TransitionInfo
	plan: TransitionPlan
	/** 图上时间，不在图上时为 null */
	playheadMs: number | null
	width: number
	deck: TransitionDeckColors
}) {
	const height = ENVELOPE_CHART_HEIGHT
	const range = useMemo(() => chartRange(plan), [plan])

	const drawing = useMemo(() => {
		const x = (t: number) => ((t - range[0]) / (range[1] - range[0])) * width

		const lanes = [outgoingLane(plan, info), incomingLane(plan, info)].map(
			(lane, index) => {
				const top = index * (ENVELOPE_LANE_HEIGHT + ENVELOPE_LANE_GAP)

				const y = (db: number) =>
					top +
					ENVELOPE_LANE_HEIGHT *
						(Math.max(FLOOR_DB, Math.min(0, db)) / FLOOR_DB)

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

		const bassSwap = plan.bassSwapMs !== null ? x(plan.bassSwapMs) : null

		return { x, lanes, bassSwap }
	}, [width, plan, info, range])

	return (
		<View style={{ width, height }}>
			<View
				style={{
					position: 'absolute',
					left: 0,
					right: 0,
					top: 0,
					height: ENVELOPE_LANE_HEIGHT,
					borderRadius: 12,
					backgroundColor: deck.lane,
				}}
			/>
			<View
				style={{
					position: 'absolute',
					left: 0,
					right: 0,
					top: ENVELOPE_LANE_HEIGHT + ENVELOPE_LANE_GAP,
					height: ENVELOPE_LANE_HEIGHT,
					borderRadius: 12,
					backgroundColor: deck.lane,
				}}
			/>
			<Canvas style={{ width, height }}>
				{drawing.lanes.map((lane) => {
					const color = lane.name === 'out' ? deck.outgoing : deck.incoming

					return [
						...lane.ticks.map((tick) => (
							<Line
								key={`${lane.name}-tick-${tick.t}`}
								p1={vec(
									tick.x,
									lane.top + (tick.bar ? 0 : ENVELOPE_LANE_HEIGHT * 0.6),
								)}
								p2={vec(tick.x, lane.top + ENVELOPE_LANE_HEIGHT)}
								color={deck.wave}
								opacity={0.22}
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
						path={diamond(
							drawing.bassSwap,
							ENVELOPE_LANE_HEIGHT + ENVELOPE_LANE_GAP / 2,
							5,
						)}
						color={deck.wave}
						opacity={0.7}
					/>
				)}
				{playheadMs !== null &&
					playheadMs >= range[0] &&
					playheadMs <= range[1] && (
						<Line
							p1={vec(drawing.x(playheadMs), 0)}
							p2={vec(drawing.x(playheadMs), height)}
							color={deck.text}
							strokeWidth={1.5}
						/>
					)}
			</Canvas>
		</View>
	)
}
