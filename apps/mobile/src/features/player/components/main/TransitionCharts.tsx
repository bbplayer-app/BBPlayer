import type {
	TransitionBeats,
	TransitionEnvelope,
	TransitionInfo,
	TransitionPlan,
} from '@bbplayer/orpheus'
import { useProgress } from '@bbplayer/orpheus'
import { memo, useEffect, useMemo, useState } from 'react'
import { AppState, View } from 'react-native'
import { Text } from 'react-native-paper'
import { Canvas, Line, Path, Skia, vec } from 'react-native-skia'

import type { TransitionDeckColors } from '@/features/player/components/main/transitionDeckTheme'
import {
	outgoingWallMs,
	transitionTimes,
} from '@/features/player/utils/transition'
import useCurrentTrackId from '@/hooks/player/useCurrentTrackId'

/**
 * 应用每回到前台一次就加一。
 *
 * Android 上应用退到后台时，系统会回收 TextureView 的画布；回来后 Skia 的静态画布（内容不变、不会再次触发绘制）
 * 不一定重画，图线就成了空白。拿这个值当 Canvas 的 key，回到前台时重新挂载画布，强制画一遍。
 */
function useForegroundEpoch() {
	const [epoch, setEpoch] = useState(0)

	useEffect(() => {
		let last = AppState.currentState

		const subscription = AppState.addEventListener('change', (state) => {
			if (state === 'active' && last !== 'active')
				setEpoch((value) => value + 1)
			last = state
		})

		return () => subscription.remove()
	}, [])

	return epoch
}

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

function lastSoundMs(plan: TransitionPlan) {
	const times = transitionTimes(plan)

	return Math.max(times.outEnd, times.inOffset + Math.max(plan.inFadeMs, 1500))
}

function chartRange(plan: TransitionPlan): [number, number] {
	return [-PAD_BEFORE_MS, lastSoundMs(plan) + PAD_AFTER_MS]
}

/** 混音波形把镜头拉近到过渡附近，前后留白比调试图少 */
function mixRange(plan: TransitionPlan): [number, number] {
	const lastSound = lastSoundMs(plan)

	return [-Math.min(5000, Math.max(3200, lastSound * 0.6)), lastSound + 2600]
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

/** 播放头单独订阅进度，避免整个图表（Skia 路径）每 200ms 重渲染 */
function MixWavePlayhead({
	info,
	plan,
	width,
	height,
	range,
	plotLeft,
	plotWidth,
}: {
	info: TransitionInfo
	plan: TransitionPlan
	width: number
	height: number
	range: [number, number]
	plotLeft: number
	plotWidth: number
}) {
	const { position } = useProgress()
	const currentTrackId = useCurrentTrackId()

	const playheadMs =
		info.phase === 'skipped'
			? null
			: chartPlayheadMs(info, plan, position * 1000, currentTrackId)

	const playheadX =
		playheadMs === null
			? null
			: plotLeft + ((playheadMs - range[0]) / (range[1] - range[0])) * plotWidth

	if (playheadX === null || playheadX < 0 || playheadX > width) {
		return null
	}

	return (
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
	)
}

function EnvelopePlayhead({
	info,
	plan,
	width,
	height,
	range,
	color,
}: {
	info: TransitionInfo
	plan: TransitionPlan
	width: number
	height: number
	range: [number, number]
	color: string
}) {
	const { position } = useProgress()
	const currentTrackId = useCurrentTrackId()

	const playheadMs =
		info.phase === 'skipped'
			? null
			: chartPlayheadMs(info, plan, position * 1000, currentTrackId)

	if (playheadMs === null || playheadMs < range[0] || playheadMs > range[1]) {
		return null
	}

	const playheadX = ((playheadMs - range[0]) / (range[1] - range[0])) * width

	return (
		<View
			pointerEvents='none'
			style={{
				position: 'absolute',
				left: playheadX - 0.75,
				top: 0,
				width: 1.5,
				height,
				backgroundColor: color,
			}}
		/>
	)
}

/** 上一首的媒体时间换算到图上时间（0 是切点，之后按实际听到的时长） */
function outgoingChartTime(plan: TransitionPlan, mediaMs: number) {
	const offset = mediaMs - plan.cutMs

	return offset <= 0 ? offset : outgoingWallMs(plan, offset)
}

/** 下一首的媒体时间换算到图上时间：inStartMs 落在下一首进来的那一刻 */
function incomingChartTime(plan: TransitionPlan, mediaMs: number) {
	return transitionTimes(plan).inOffset + (mediaMs - plan.inStartMs)
}

/** 冲刷收完后上一首整体关掉的时长，和原生 WASH_CLOSE_FRAMES 一致 */
const WASH_CLOSE_MS = 30

/** 与 MixRouting 一致，在基础淡化上叠加输出时钟的增益曲线。 */
function gainTrim(plan: TransitionPlan, side: 'out' | 'in', t: number) {
	const points = plan.program?.lanes.find(
		(lane) => lane.side === side && lane.target === 'gain',
	)?.points

	if (!points?.length) return 1
	let prev = points[0]

	if (t <= prev.ms) return prev.value

	for (let i = 1; i < points.length; i++) {
		const next = points[i]

		if (t <= next.ms)
			return (
				prev.value +
				((next.value - prev.value) * (t - prev.ms)) / (next.ms - prev.ms)
			)
		prev = next
	}

	return prev.value
}

function outgoingGain(plan: TransitionPlan, t: number) {
	const times = transitionTimes(plan)
	let g: number

	if (t < times.holdEnd) {
		g = 1
	} else if (plan.outFadeMs <= 0) {
		g = 0
	} else {
		const x = (t - times.holdEnd) / plan.outFadeMs
		g = x >= 1 ? 0 : Math.cos((x * Math.PI) / 2)
	}

	if (times.washEnd !== null && t > times.washEnd) {
		g *= Math.max(0, 1 - (t - times.washEnd) / WASH_CLOSE_MS)
	}

	return g * gainTrim(plan, 'out', t)
}

function incomingGain(plan: TransitionPlan, t: number) {
	const { inOffset } = transitionTimes(plan)

	if (t < inOffset) return 0

	const trim = gainTrim(plan, 'in', t)

	if (plan.inFadeMs <= 0) return trim
	const x = (t - inOffset) / plan.inFadeMs

	return trim * (x >= 1 ? 1 : Math.sin((x * Math.PI) / 2))
}

/** 回声返回的增益；不是回声收尾时为 null */
function echoWetGain(plan: TransitionPlan, t: number) {
	if (plan.mode !== 'echo_out' || !plan.echoDelayMs) return null
	const times = transitionTimes(plan)

	let g: number

	if (t < times.holdEnd) {
		g = 1
	} else {
		const f = t - times.holdEnd
		g = f >= plan.outFadeMs ? 0 : Math.cos((f / plan.outFadeMs) * (Math.PI / 2))
	}

	// 下一首进来得很急时，回声在下一首进来后一个回声间隔里让开
	if (plan.inFadeMs * 4 <= plan.echoDelayMs && t > times.inOffset) {
		g *= Math.max(0, 1 - (t - times.inOffset) / plan.echoDelayMs)
	}

	return g
}

/** 回声收尾时上一首的原声：保持结束后的二三十毫秒里很快收掉，只剩回声 */
function outgoingDryGain(plan: TransitionPlan, t: number) {
	const echo = echoWetGain(plan, t)

	if (echo === null) return outgoingGain(plan, t)
	const { holdEnd } = transitionTimes(plan)

	if (t < holdEnd) return 1

	const len = Math.max(1, (plan.echoDelayMs ?? 0) / ECHO_DRY_FADE_DIVISOR)
	const f = t - holdEnd

	if (f >= len) return 0

	return Math.cos((f / len) * (Math.PI / 2))
}

/** 上一首实际听到的增益：回声收尾时是原声加上回声 */
function outgoingAudibleGain(plan: TransitionPlan, t: number) {
	const echo = echoWetGain(plan, t)

	if (echo === null) return outgoingGain(plan, t)

	return Math.min(1, outgoingDryGain(plan, t) + echo * ECHO_WET)
}

/**
 * 低音交接带有没有内容：对拍混音换低音，或者淡出后切换的冲刷
 * （上一首先收低音）。其他模式原生也过三段，但低音不单独动。
 */
function bandsIsolated(plan: TransitionPlan) {
	return plan.bassSwapMs !== null || plan.wash
}

/** [from] 到 [to] 之间 0 到 1 的等功率推子，和原生 TransitionShape.smoothRamp 一致 */
function smoothRamp(t: number, from: number, to: number) {
	if (t <= from) return 0

	if (to <= from || t >= to) return 1

	return Math.sin((Math.PI / 2) * ((t - from) / (to - from)))
}

/** 换低音那拍前后各 30ms 从 0 推到 1 */
function bassSwapRamp(swap: number | null, t: number) {
	if (swap === null) return 0
	const start = swap - BASS_SWAP_RAMP_MS / 2

	if (t <= start) return 0

	if (t >= start + BASS_SWAP_RAMP_MS) return 1

	return (t - start) / BASS_SWAP_RAMP_MS
}

/**
 * 每个 deck 的低 / 中 / 高增益（已乘上整体淡入淡出），和原生 TransitionShape 一致。
 *
 * 上一首：低音在换低音那拍交出去；中频从换低音（没有就从开始淡出）起，
 * 在剩下时长的前 60% 收掉；冲刷时低音、中频再按冲刷时间先后收掉。
 * 下一首只在有换低音时分段：高频一进来就在，中频推到换低音才满，低音等那一拍。
 */
function bandLevels(plan: TransitionPlan, side: 'out' | 'in') {
	const times = transitionTimes(plan)
	const swap = times.bassSwap
	const swapStart = swap === null ? null : swap - BASS_SWAP_RAMP_MS / 2
	const swapEnd = swap === null ? null : swap + BASS_SWAP_RAMP_MS / 2
	const end = times.holdEnd + plan.outFadeMs
	const midFrom = swapEnd ?? times.holdEnd
	const midOutDone = midFrom + Math.max(1, (end - midFrom) * OUT_MID_SHARE)

	if (side === 'in') {
		return (t: number): [number, number, number] => {
			const m = incomingGain(plan, t)

			if (swapStart === null) return [m, m, m]

			return [
				m * bassSwapRamp(swap, t),
				m * smoothRamp(t, times.inOffset, swapStart),
				m,
			]
		}
	}

	return (t: number): [number, number, number] => {
		const m = outgoingGain(plan, t)
		let low = 1 - bassSwapRamp(swap, t)
		let mid = 1 - smoothRamp(t, midFrom, midOutDone)

		if (times.washStart !== null && times.washEnd !== null) {
			const len = times.washEnd - times.washStart
			low *= 1 - smoothRamp(t, times.washStart, times.washStart + len * 0.4)
			mid *= 1 - smoothRamp(t, times.washStart + len * 0.2, times.washEnd)
		}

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
function TransitionMixWaveImpl({
	info,
	plan,
	width,
	deck,
	density = 'full',
}: {
	info: TransitionInfo
	plan: TransitionPlan
	width: number
	deck: TransitionDeckColors
	/** 卡片矮时换更简洁的一档，而不是把图表裁掉 */
	density?: MixDensity
}) {
	const epoch = useForegroundEpoch()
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

		const stripY = (g: number) =>
			stripTop + stripHeight - 1.5 - g * (stripHeight - 3)

		const times = transitionTimes(plan)

		// 上一首淡出结束后就没声音了，波形不再往右画
		const tailRange: [number, number] = [
			range[0],
			Math.min(range[1], times.outEnd),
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
						(ms) => incomingChartTime(plan, ms),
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
				plan.echoDelayMs != null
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
			bassSwapX: times.bassSwap !== null ? toX(times.bassSwap) : null,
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
		stripTop,
	])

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
			{isolated && (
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
			)}
			<Canvas
				key={`wave-${epoch}`}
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
				{isolated &&
					drawing.bassSwapX !== null &&
					drawing.bassSwapX >= plotLeft && (
						<Line
							p1={vec(drawing.bassSwapX - plotLeft, stripTop)}
							p2={vec(drawing.bassSwapX - plotLeft, stripTop + stripHeight)}
							color='#FFFFFF'
							opacity={0.16}
							strokeWidth={1}
						/>
					)}
				{isolated && (
					<>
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
					</>
				)}
			</Canvas>
			{isolated && (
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
			)}
			<MixWavePlayhead
				info={info}
				plan={plan}
				width={width}
				height={height}
				range={range}
				plotLeft={plotLeft}
				plotWidth={plotWidth}
			/>
		</View>
	)
}

export const TransitionMixWave = memo(TransitionMixWaveImpl)

interface EnvelopeLane {
	toChart: (mediaMs: number) => number
	gain: (chartMs: number) => number
	envelope: TransitionEnvelope | null | undefined
	beats: TransitionBeats | null | undefined
}

function outgoingLane(
	plan: TransitionPlan,
	envelope: TransitionEnvelope | null | undefined,
	beats: TransitionBeats | null | undefined,
): EnvelopeLane {
	return {
		toChart: (ms) => outgoingChartTime(plan, ms),
		gain: (t) => outgoingAudibleGain(plan, t),
		envelope,
		beats,
	}
}

function incomingLane(
	plan: TransitionPlan,
	envelope: TransitionEnvelope | null | undefined,
	beats: TransitionBeats | null | undefined,
): EnvelopeLane {
	return {
		toChart: (ms) => incomingChartTime(plan, ms),
		gain: (t) => incomingGain(plan, t),
		envelope,
		beats,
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
	const barBeats = b.barBeats ?? 4
	const ticks: { t: number; bar: boolean }[] = []

	for (let i = 0; i < b.count; i++) {
		const ms = b.firstBeatMs + i * b.periodMs
		const t = lane.toChart(ms)

		if (t < range[0] || t > range[1]) continue

		const bar =
			b.downbeatMs !== null &&
			((Math.round((ms - b.downbeatMs) / b.periodMs) % barBeats) + barBeats) %
				barBeats ===
				0

		ticks.push({ t, bar })
	}

	return ticks
}

/**
 * 调试图：淡色是原始响度，实色是乘上音量曲线后的响度；
 * 竖线是拍点和小节线，菱形是换低音的位置。
 */
function TransitionEnvelopeChartImpl({
	info,
	plan,
	width,
	deck,
}: {
	info: TransitionInfo
	plan: TransitionPlan
	width: number
	deck: TransitionDeckColors
}) {
	const epoch = useForegroundEpoch()
	const height = ENVELOPE_CHART_HEIGHT
	const range = useMemo(() => chartRange(plan), [plan])

	const drawing = useMemo(() => {
		const x = (t: number) => ((t - range[0]) / (range[1] - range[0])) * width

		const lanes = [
			outgoingLane(plan, info.tail, info.tailBeats),
			incomingLane(plan, info.head, info.headBeats),
		].map((lane, index) => {
			const top = index * (ENVELOPE_LANE_HEIGHT + ENVELOPE_LANE_GAP)

			const y = (db: number) =>
				top +
				ENVELOPE_LANE_HEIGHT * (Math.max(FLOOR_DB, Math.min(0, db)) / FLOOR_DB)

			return {
				name: index === 0 ? 'out' : 'in',
				top,
				...envelopePaths(lane, x, y, range),
				ticks: beatTicks(lane, range).map((tick) => ({
					...tick,
					x: x(tick.t),
				})),
			}
		})

		const { bassSwap: swapAt } = transitionTimes(plan)
		const bassSwap = swapAt !== null ? x(swapAt) : null

		return { lanes, bassSwap }
	}, [width, plan, info.tail, info.head, info.tailBeats, info.headBeats, range])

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
			<Canvas
				key={`envelope-${epoch}`}
				style={{ width, height }}
			>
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
			</Canvas>
			<EnvelopePlayhead
				info={info}
				plan={plan}
				width={width}
				height={height}
				range={range}
				color={deck.text}
			/>
		</View>
	)
}

export const TransitionEnvelopeChart = memo(TransitionEnvelopeChartImpl)
